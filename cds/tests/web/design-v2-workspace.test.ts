import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium, type Browser, type BrowserContextOptions, type Locator, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DesignComment, DesignEntry, DesignFeedback, DesignRequirement, DesignRun, DesignScreen, DesignThumbnailStatus, DesignVersion, DesignViewerState, DesignWorkspace } from '../../src/shared/design-workspace';
import { designQuestionWays } from '../../src/shared/design-questions';
import { designHandoffFailureMessages } from '../../src/shared/design-handoff';
import { PlanDetails, planningBoardSummary } from '../../web/src/pages/engineering-planning/PlanningDecisionViews';
import type { DecisionRecap, PlanningBoard } from '../../src/shared/engineering-planning';
import { matchingDecisions } from '../../web/src/pages/engineering-planning/DecisionHistory';
import { compareDesignObservations, designLayoutIssues, measureDesignPage } from '../../src/services/design-acceptance-observations';
import { measureDesignTextContrast } from '../../src/services/design-text-contrast';
import { decorateDesignPrototype } from '../../src/services/design-prototype';
import { DesignWorkspacePage } from '../../web/src/pages/DesignWorkspacePage';
import { preloadDesignPanels } from '../../web/src/pages/design-workspace/DesignPanels';
import { EngineeringPlanningPage } from '../../web/src/pages/EngineeringPlanningPage';
import { usePlanningRead } from '../../web/src/pages/engineering-planning/planning-ui';

const fromWeb = createRequire(path.resolve('web/package.json'));
const { MemoryRouter } = fromWeb('react-router-dom');

vi.mock('../../web/src/pages/engineering-planning/planning-ui', async importOriginal => ({
  ...await importOriginal<typeof import('../../web/src/pages/engineering-planning/planning-ui')>(),
  usePlanningRead: vi.fn(),
}));

// renderToStaticMarkup cannot await imports. Load the same detail modules
// before synchronous renders. The separate Chromium bundle still loads on demand.
beforeAll(async () => { await preloadDesignPanels(); });
afterEach(() => vi.unstubAllGlobals());

let fixtureBrowser: Promise<Browser> | undefined;
afterAll(async () => { await fixtureBrowser?.then(browser => browser.close()); });

function getFixtureBrowser() {
  return fixtureBrowser ??= chromium.launch({ headless: true,
    ...(process.env.CDS_CHROMIUM_PATH ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' }),
  });
}

async function fixturePage(options?: BrowserContextOptions) {
  return (await getFixtureBrowser()).newPage({ ...options, serviceWorkers: 'block' });
}

const projectId = 'fixture-design-v2';
const frameworkId = 'FW-fixture';
const at = '2026-11-20T00:00:00.000Z';
const author = { id: 'fixture-member', label: '示例评审人' };
const frameworkTitle = '示例共享框架';
const boundTitle = '评审工作台改进';
const latestBoundTitle = '分支列表改进';
const unboundTitle = '尚未绑定示例稿';
const deliveryPath = 'docs/review-workspace.md';
const tag = '评审示例标签';
const thumbnailPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPwL5wJAAJsAVpBgUBhAAAAAElFTkSuQmCC', 'base64');
const first: DesignVersion = {
  version: 1, title: boundTitle, sourceCommit: 'a'.repeat(40), sha256: '1'.repeat(64),
  prototypeId: 'artifact-prototype', createdAt: at, publisher: author, rationale: '',
  screens: [], acceptance: [], spec: {}, tags: [tag], decisionIds: [], resolves: {},
  framework: frameworkId, frameworkVersion: 1,
};
const second: DesignVersion = {
  ...first, version: 2, sourceCommit: 'b'.repeat(40), sha256: '2'.repeat(64),
  delivery: {
    archiveId: 'artifact-archive', archiveRoot: '', warnings: [],
    files: [{ id: 'artifact-doc', path: deliveryPath, kind: 'guide', size: 2048, sha256: '3'.repeat(64), text: true }],
  },
};
const bound: DesignEntry = { id: 'DSN-fixture-bound', projectId, versions: [first, second], frozen: 1, comments: [], runs: [] };
const latestBound: DesignEntry = {
  id: 'DSN-fixture-current', projectId, frozen: 1, comments: [], runs: [],
  versions: [{ ...first, title: latestBoundTitle, frameworkVersion: 2 }],
};
const unbound: DesignEntry = {
  id: 'DSN-fixture-unbound', projectId, comments: [], runs: [],
  versions: [{ ...first, title: unboundTitle, framework: undefined, frameworkVersion: undefined }],
};
const workspace: DesignWorkspace = {
  projectId, designs: [bound, latestBound, unbound],
  frameworks: [{ id: frameworkId, projectId, versions: [1, 2].map(version => ({
    version, title: frameworkTitle, sourceCommit: 'c'.repeat(40), at, by: author.id,
    note: '维护共享控件的一致性。', material: { tokens: { colors: { primary: '#d05710' } } },
  })) }],
  permissions: { write: true, feedback: true, review: true, sign: true, steward: true, actorId: author.id },
};
const recap: DecisionRecap = {
  id: 'ADR-fixture', title: '导出完成后再通知', rationale: '大家不用守着页面等。', day: '2026-11-20', dateSource: 'decision',
  status: 'accepted', aliases: ['文件下载'], appliesTo: [{ kind: 'module', ref: 'Export' }],
};
const board: PlanningBoard = {
  projectId, protocolVersion: 1, permissions: ['read', 'write'], today: '2026-11-20', pendingReviewCount: 0,
  proposals: [], decisions: [], events: [],
  plans: Array.from({ length: 12 }, (_, index): PlanningBoard['plans'][number] => ({
    id: `PLN-fixture-${index}`, projectId, version: 1, createdAt: at, updatedAt: at,
    title: index === 0 ? '用于窄屏回归的推进计划' : `控制台布局检视 ${index} · ${'PlanningLayoutReference'.repeat(3)}`,
    source: { type: 'manual', ref: 'fixture-plan' }, steps: [{ id: 'step-1', kind: 'task', title: '核对页面尺寸', status: 'doing' }],
  })),
};

function historyScreen(id: string, name: string): DesignScreen {
  return { id, name, route: `#/${id}`, viewport: 'desktop', themes: ['light', 'dark'], impl: null };
}
const previousScreen = historyScreen('previous-settings', '旧版设置第二张画面');
const currentScreen = historyScreen('current-settings', '最新版设置画面');
const previousComment: DesignComment = {
  id: 'CMT-fixture-previous', version: 1, screenId: previousScreen.id, body: '旧版评论仍需跟进',
  x: 0.3, y: 0.4, author, createdAt: at, closed: false,
  replies: [{ author, at, body: '保留了旧版评论的回复' }], reviews: [],
};
const currentComment: DesignComment = {
  ...previousComment, id: 'CMT-fixture-current', version: 2, screenId: currentScreen.id, body: '最新版画面的评论', replies: [],
};
const previousFeedback: DesignFeedback = {
  id: 'FDB-fixture-previous', version: 1, screenId: previousScreen.id, category: 'implementation', title: '旧版实施反馈',
  body: '旧版反馈仍需跟进', evidence: ['docs/fixture-previous.md'], author, createdAt: at, status: 'responded',
  replies: [{ author, at, body: '关联已发布的新修订', revision: 2 }], decisions: [],
};
const currentFeedback: DesignFeedback = {
  ...previousFeedback, id: 'FDB-fixture-current', version: 2, screenId: currentScreen.id, title: '最新版实施反馈',
  body: '记录最新版实现情况', status: 'open', evidence: [], replies: [],
};
const historyDraft: DesignEntry = {
  ...bound, id: 'DSN-fixture-comment-history',
  versions: [{ ...first, prototypeId: 'fixture-prototype-v1', screens: [historyScreen('previous-overview', '旧版首张画面'), previousScreen] },
    { ...second, prototypeId: 'fixture-prototype-v2', screens: [currentScreen] }],
  comments: [previousComment, currentComment], feedback: [previousFeedback, currentFeedback],
};
const historyWorkspace: DesignWorkspace = { ...workspace, designs: [historyDraft] };
const guidedVersion: DesignVersion = {
  ...historyDraft.versions[1], version: 18,
  screens: [currentScreen, ...['comments', 'deliver'].map(pane => ({
    ...historyScreen(`fixture-${pane}`, pane), route: `#/design?pane=${pane}`,
  }))],
};
const guidedDraft = { ...historyDraft, versions: [...historyDraft.versions, guidedVersion] };
const guidedWorkspace = { ...historyWorkspace, designs: [guidedDraft] };

const acceptanceScreen: DesignScreen = { ...historyScreen('acceptance-list', '交接列表'), themes: ['light'], impl: '/fixture-list' };
const legacyAcceptanceVersion: DesignVersion = {
  ...unbound.versions[0], version: 5, title: '交接列表旧稿', screens: [acceptanceScreen],
  acceptance: [
    { id: 'A-01', rule: '交接备注完整可读', how: 'human', priority: 'normal', slots: ['desktop-light'], screenId: acceptanceScreen.id },
    { id: 'A-02', rule: '列表在一秒内可交互', how: 'measure', priority: 'normal', slots: ['desktop-light'], screenId: acceptanceScreen.id },
  ],
};
const legacyAcceptanceDraft: DesignEntry = {
  ...unbound, id: 'DSN-fixture-legacy-acceptance', versions: [legacyAcceptanceVersion], frozen: 5, pullRequest: 52,
};
const standardMethods = ['人工', 'MECE 覆盖', '对照图', '视觉', '历史易错', '流程', '冒烟', '验收债务'];

describe('稿件通用验收手段', () => {
  beforeAll(async () => {
    await Promise.all([getFixtureBrowser(), getBrowserDesignScript()]);
  }, 45_000);

  it('V5 无分手段计划的稿件从设计库进入后显示完整目录、未运行状态和键盘导航', async () => {
    const input = { ...workspace, designs: [legacyAcceptanceDraft] };
    const css = await layoutStyles(design(`&design=${legacyAcceptanceDraft.id}&version=5&tab=accept`, input), acceptanceStyles);
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl());
      await applyFixtureStyles(page, css);
      await page.getByRole('link', { name: legacyAcceptanceVersion.title, exact: true }).click();
      await page.getByRole('navigation', { name: '稿件标签' }).getByRole('button', { name: /^验收/ }).click();
      const tablist = page.getByRole('tablist', { name: '验收手段' });
      await tablist.waitFor();
      expect(await tablist.getByRole('tab').count()).toBe(10);
      for (const name of standardMethods) {
        const tab = tablist.getByRole('tab', { name: new RegExp(`^${name}`) });
        expect(await tab.getByRole('img', { name: '未运行', exact: true }).count(), name).toBe(1);
      }
      await page.getByText('验收计划待配置', { exact: false }).first().waitFor();
      expect(await page.locator('html').getAttribute('data-theme')).toBe('light');
      await checkAcceptanceLayout(page, 'acceptance-v5-desktop-overview');
      const overview = tablist.getByRole('tab', { name: /^总览/ });
      const debt = tablist.getByRole('tab', { name: /^验收债务/ });
      await overview.focus();
      await page.keyboard.press('End');
      await page.waitForURL(url => url.searchParams.get('check') === 'debt' && url.searchParams.get('design') === legacyAcceptanceDraft.id);
      expect(await page.getByRole('combobox', { name: '稿件版本' }).inputValue()).toBe('5');
      expect(await debt.getAttribute('aria-selected')).toBe('true');
      expect(await debt.evaluate(node => node === document.activeElement)).toBe(true);
      await page.getByRole('tabpanel', { name: /^验收债务/ }).getByText('未运行', { exact: true }).waitFor();
      await page.keyboard.press('Home');
      await page.waitForURL(url => !url.searchParams.has('check'));
      expect(await overview.getAttribute('aria-selected')).toBe('true');
      expect(await overview.evaluate(node => node === document.activeElement)).toBe(true);
      await page.goBack();
      await page.getByRole('tabpanel', { name: /^验收债务/ }).waitFor();
      await page.reload();
      await applyFixtureStyles(page, css);
      await page.getByRole('tabpanel', { name: /^验收债务/ }).waitFor();
      expect(await tablist.locator('[tabindex="0"]').count()).toBe(1);
      await tablist.getByRole('tab', { name: /^MECE 覆盖/ }).click();
      const coverage = page.getByRole('tabpanel', { name: /^MECE 覆盖/ });
      for (const dimension of ['正确性', '兼容性', '性能容量', '安全合规', '运维部署', '用户体验']) {
        await coverage.getByText(dimension, { exact: true }).waitFor();
      }
      await tablist.getByRole('tab', { name: /^视觉/ }).click();
      const visual = page.getByRole('tabpanel', { name: /^视觉/ });
      for (let check = 1; check <= 10; check++) {
        const id = `V-${String(check).padStart(2, '0')}`;
        await visual.getByText(new RegExp('^' + id + '\\b')).waitFor();
      }
      expect(commands).toHaveLength(0);
    }, { viewport: { width: 1280, height: 800 }, colorScheme: 'light', reducedMotion: 'reduce' });
  }, 20_000);

  it('375px 触屏从设计库打开旧稿的流程和验收债务，页面没有横向溢出', async () => {
    const input = { ...workspace, designs: [legacyAcceptanceDraft] };
    const css = await layoutStyles(design(`&design=${legacyAcceptanceDraft.id}&version=5&tab=accept`, input), acceptanceStyles);
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl());
      await applyFixtureStyles(page, css);
      expect(await page.evaluate(() => ({ width: innerWidth, points: navigator.maxTouchPoints }))).toEqual({ width: 375, points: 1 });
      await page.getByRole('link', { name: legacyAcceptanceVersion.title, exact: true }).tap();
      await page.getByRole('navigation', { name: '稿件标签' }).getByRole('button', { name: /^验收/ }).tap();
      expect(await page.locator('html').getAttribute('data-theme')).toBe('dark');
      const tablist = page.getByRole('tablist', { name: '验收手段' });
      await tablist.getByRole('tab', { name: /^流程/ }).tap();
      const flow = page.getByRole('tabpanel', { name: /^流程/ });
      await flow.getByText('未运行', { exact: true }).waitFor();
      await checkAcceptanceLayout(page, 'acceptance-v5-phone-flow');
      await tablist.getByRole('tab', { name: /^验收债务/ }).tap();
      const debt = page.getByRole('tabpanel', { name: /^验收债务/ });
      await debt.getByText(/列表在一秒内可交互/).waitFor();
      await checkAcceptanceLayout(page, 'acceptance-v5-phone-debt');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(376);
      expect(commands).toHaveLength(0);
    }, { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, colorScheme: 'dark', reducedMotion: 'reduce' });
  }, 25_000);

  it('旧稿历史运行深链保留签收和各方法的真实证据，只读成员不能修改', async () => {
    const historicalRun: DesignRun = {
      id: 'RUN-fixture-archived', version: 5, pullRequest: 52, commit: 'c'.repeat(40), createdAt: at,
      previewUrl: `${browserDesignOrigin}/fixture-preview`, verdict: 'conditional',
      signed: { by: author.id, at, verdict: 'conditional' },
      cells: [
        { itemId: 'A-01', slot: 'desktop-light', status: 'passed', actual: '已逐字复核旧稿的交接说明', recordedBy: author.label },
        { itemId: 'A-02', slot: 'desktop-light', status: 'missing', actual: '暂无可重复的计时探针', debtId: 'DEBT-fixture-5' },
      ],
      flows: [{ id: 'F-05', title: '维护者完成交接', role: '维护者', dimension: 'correctness', by: author.label, at, status: 'passed',
        steps: [{ action: '提交交接', expected: '显示回执', actual: '旧稿交接回执已显示', status: 'passed' }] }],
      smoke: [{ id: 'S-05', title: '交接列表 API', dimension: 'operations', by: author.label, at, status: 'passed',
        target: 'api', path: '/api/fixture-handoff', expected: 'HTTP 200', actual: '旧稿接口返回 200，耗时 90 ms' }],
      regress: { 'K-05': { status: 'passed', evidence: '旧稿复查后首行未被遮住', by: author.label, at } },
      issues: { 'A-02': { id: 'DEBT-fixture-5', pending: false } },
    };
    const recentRun: DesignRun = {
      id: 'RUN-fixture-recent', version: 5, pullRequest: 52, commit: 'd'.repeat(40), createdAt: '2026-11-21T00:00:00Z',
      previewUrl: historicalRun.previewUrl, verdict: 'needs_evidence', cells: [], issues: {},
    };
    const draft: DesignEntry = { ...legacyAcceptanceDraft, runs: [historicalRun, recentRun], knownIssues: [
      { id: 'K-05', problem: '交接输入框遮住首行', sources: [{ kind: 'defect', ref: 'BUG-fixture-5', count: 2 }],
        how: '查看页面首行', check: '首行完整可见', screenIds: [acceptanceScreen.id], at, by: author.id },
      { id: 'K-06', problem: '后续才登记的历史问题', sources: [{ kind: 'feedback', ref: 'FDB-fixture-6', count: 1 }],
        how: '打开列表', check: '出现搜索框', screenIds: [], at: recentRun.createdAt, by: author.id },
    ] };
    const input: DesignWorkspace = { ...workspace, designs: [draft], permissions: {
      ...workspace.permissions, write: false, review: false, sign: false, steward: false,
    } };
    await withDesignBrowser(() => input, async (page, commands) => {
      const overview = { design: draft.id, version: '5', tab: 'accept' };
      await page.goto(browserDesignUrl({ ...overview, run: historicalRun.id }));
      const tablist = page.getByRole('tablist', { name: '验收手段' });
      const signed = page.locator('.dw-acceptance').getByText('已签收', { exact: true }).first();
      const history = page.getByRole('combobox', { name: '查看历史运行' });
      await signed.waitFor();
      expect(await history.inputValue()).toBe(historicalRun.id);
      await history.selectOption(recentRun.id);
      await page.waitForURL(url => url.searchParams.get('run') === recentRun.id);
      await signed.waitFor({ state: 'hidden' });
      await page.goBack();
      await signed.waitFor();
      expect(await history.inputValue()).toBe(historicalRun.id);
      expect(await page.getByRole('button', { name: '签收', exact: true }).count()).toBe(0);
      for (const [method, evidence] of [
        ['历史易错', '旧稿复查后首行未被遮住'], ['流程', '旧稿交接回执已显示'], ['冒烟', '旧稿接口返回 200，耗时 90 ms'],
      ]) {
        await tablist.getByRole('tab', { name: new RegExp(`^${method}`) }).click();
        const panel = page.getByRole('tabpanel', { name: new RegExp(`^${method}`) });
        await panel.getByText(evidence, { exact: false }).waitFor();
        expect(new URL(page.url()).searchParams.get('run')).toBe(historicalRun.id);
        if (method === '历史易错') {
          expect(await panel.getByText('缺陷 BUG-fixture-5 · 2 次', { exact: true }).isVisible()).toBe(true);
          expect(await panel.getByText('后续才登记的历史问题', { exact: true }).count()).toBe(0);
          expect(await panel.getByRole('button', { name: /登记易错项|记录复查/ }).count()).toBe(0);
        }
      }
      await tablist.getByRole('tab', { name: /^人工/ }).click();
      const manual = page.getByRole('tabpanel', { name: /^人工/ });
      await manual.getByRole('button', { name: /桌面.*通过/ }).click();
      const proof = page.getByRole('dialog', { name: /^A-01/ });
      await proof.getByText('已逐字复核旧稿的交接说明', { exact: false }).waitFor();
      expect(await proof.getByRole('button', { name: /我看过/ }).count()).toBe(0);
      await proof.getByRole('button', { name: '关闭', exact: true }).click();
      await proof.waitFor({ state: 'hidden' });
      await tablist.getByRole('tab', { name: /^验收债务/ }).click();
      const debt = page.getByRole('tabpanel', { name: /^验收债务/ }).getByRole('link', { name: /DEBT-fixture-5/ });
      await debt.waitFor();
      expect(new URL((await debt.getAttribute('href'))!, browserDesignOrigin).searchParams.get('item')).toBe('DEBT-fixture-5');
      await page.reload();
      await debt.waitFor();
      await page.goto(browserDesignUrl({ ...overview, check: 'flow' }));
      const recentFlow = page.getByRole('tabpanel', { name: /^流程/ });
      await recentFlow.getByText('未运行', { exact: true }).waitFor();
      expect(await recentFlow.getByText('旧稿交接回执已显示', { exact: false }).count()).toBe(0);
      expect(commands).toHaveLength(0);
    }, { viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  }, 25_000);

  it('旧稿仅按原验收判据和签收权限送出当前运行编号', async () => {
    const version: DesignVersion = { ...legacyAcceptanceVersion, acceptance: legacyAcceptanceVersion.acceptance.slice(0, 1) };
    const run: DesignRun = {
      id: 'RUN-fixture-signable', version: 5, pullRequest: 52, commit: 'e'.repeat(40), createdAt: at,
      previewUrl: `${browserDesignOrigin}/fixture-preview`, verdict: 'passed', issues: {},
      cells: [{ itemId: 'A-01', slot: 'desktop-light', status: 'passed', actual: '交接说明可读', recordedBy: author.label }],
    };
    const draft = { ...legacyAcceptanceDraft, versions: [version], runs: [run] };
    let canSign = false;
    await withDesignBrowser(() => ({ ...workspace, designs: [draft], permissions: { ...workspace.permissions, sign: canSign } }),
      async (page, commands) => {
        await page.route(`${browserDesignOrigin}/api/projects/${projectId}/planning/preview/${run.pullRequest}`,
          route => route.fulfill({ json: { projectId, commit: run.commit, url: run.previewUrl } }));
        await page.goto(browserDesignUrl({ design: draft.id, version: '5', tab: 'accept' }));
        const panel = page.getByRole('tabpanel', { name: /^总览/ });
        await panel.getByText('签收', { exact: true }).first().waitFor();
        const sign = panel.getByRole('button', { name: '签收', exact: true });
        expect(await sign.count()).toBe(0);
        expect(commands).toHaveLength(0);

        canSign = true;
        await page.reload();
        await sign.waitFor();
        await expect.poll(() => sign.isEnabled()).toBe(true);
        await sign.click();
        await expect.poll(() => commands.length).toBe(1);
        expect(commands[0]).toMatchObject({ type: 'acceptance.sign', designId: draft.id, runId: run.id });
      });
  }, 20_000);

  it('新稿保留未启用和不适用的理由，无运行时没有完成徽标', async () => {
    const disabledReason = '本轮只核对静态的交接界面';
    const skippedReason = '本稿没有新增页面或接口';
    const version: DesignVersion = {
      ...legacyAcceptanceVersion, version: 6, title: '交接列表新稿', acceptanceMode: 'objective',
      acceptancePlan: { flow: { enabled: false, reason: disabledReason }, smoke: { applicable: false, reason: skippedReason } },
      acceptance: legacyAcceptanceVersion.acceptance.map(rule => ({ ...rule, dimension: rule.how === 'measure' ? 'performance' : 'experience' })),
      risks: [
        { dimension: 'performance', risk: '列表响应超时', ruleIds: ['A-02'] },
        ...(['correctness', 'compatibility', 'security', 'operations', 'experience'] as const).map(dimension =>
          ({ dimension, risk: '无新增风险', ruleIds: [], reason: '沿用现有交接流程' })),
      ],
    };
    const draft = { ...legacyAcceptanceDraft, versions: [version], frozen: 6 };
    const input = { ...workspace, designs: [draft], permissions: { ...workspace.permissions, review: false, write: false, sign: false } };
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl({ design: draft.id, version: '6', tab: 'accept' }));
      const tablist = page.getByRole('tablist', { name: '验收手段' });
      await tablist.waitFor();
      expect(await tablist.getByRole('tab').count()).toBe(10);
      expect(await tablist.getByRole('img', { name: '已完成', exact: true }).count()).toBe(0);
      await tablist.getByRole('tab', { name: /MECE 覆盖/ }).click();
      const coverage = page.getByRole('tabpanel', { name: /MECE 覆盖/ });
      await coverage.getByRole('table', { name: 'MECE 风险覆盖' }).waitFor();
      expect(await coverage.getByText('已完成', { exact: true }).count()).toBe(0);
      expect(await coverage.getByText('完成 6/6', { exact: true }).count()).toBe(0);
      for (const [method, reason, state] of [['流程', disabledReason, '未启用'], ['冒烟', skippedReason, '不适用']]) {
        await tablist.getByRole('tab', { name: new RegExp(method) }).click();
        const panel = page.getByRole('tabpanel', { name: new RegExp(method) });
        await panel.getByText(reason, { exact: true }).waitFor();
        await panel.getByText(state, { exact: true }).waitFor();
        expect(await panel.getByRole('button', { name: '启用', exact: true }).count()).toBe(0);
      }
      expect(commands).toHaveLength(0);
    });
  }, 20_000);
});

describe('V37 阶段一', () => {
  const version: DesignVersion = {
    ...legacyAcceptanceVersion, version: 7, title: '交接列表验收示例', acceptanceMode: 'objective',
    acceptance: [{ ...legacyAcceptanceVersion.acceptance[1], rule: '测量交接列表响应时间，免去人工计时' }],
  };
  const issue = '交接输入框曾遮住首行';
  const draft: DesignEntry = {
    ...legacyAcceptanceDraft, id: 'DSN-fixture-unified-acceptance', versions: [version], frozen: version.version,
    knownIssues: [{ id: 'K-fixture-handoff', problem: issue, sources: [{ kind: 'defect', ref: 'BUG-fixture-handoff', count: 1 }],
      how: '打开交接列表首行', check: '首行内容完整可见', screenIds: [acceptanceScreen.id], at, by: author.id }],
  };
  const input = { ...workspace, designs: [draft] };
  const location = { design: draft.id, version: String(version.version), tab: 'accept' };
  const tabs = (page: Page) => page.getByRole('tablist', { name: /验收方式|验收手段/ });

  beforeAll(async () => {
    await Promise.all([getFixtureBrowser(), getBrowserDesignScript()]);
  }, 45_000);

  it('从记录进入验收只读同轮检查项，回执为空、错轮或错提交后可以重试并返回原记录', async () => {
    const run: DesignRun = {
      id: 'RUN-record', version: version.version, taskId: 'task-record', upgradeId: 'upgrade-record',
      pullRequest: draft.pullRequest, previewUrl: browserDesignOrigin + '/fixture-preview', commit: 'e'.repeat(40),
      createdAt: at, cells: [], verdict: 'needs_evidence', issues: {},
    };
    const task = {
      id: run.taskId, projectId, designId: draft.id, version: run.version, upgradeId: run.upgradeId, commit: run.commit,
      title: '当前交接', ways: designQuestionWays.filter(way => way.id === 'human'),
      cases: [{ caseId: 'custom-record', title: '核对记录原文', wayId: 'human', steps: [],
        assertions: [{ description: '能读到接手依据' }] }], results: {}, summary: { gate: 'fail' },
    };
    const errors = [{}, { task: { ...task, id: 'old-task' } }, { task: { ...task, designId: 'another' } },
      { task: { ...task, projectId: 'another' } }, { task: { ...task, version: 3 } },
      { task: { ...task, upgradeId: 'another' } }, { task: { ...task, commit: 'c'.repeat(40) } },
      { task: { ...task, cases: null } }, { task: { ...task, cases: [] } }, { task: { ...task, cases: [{}] } }];
    let response: unknown = errors[0];
    await withDesignBrowser(() => ({ ...input, designs: [{ ...draft, runs: [run] }] }), async (page, commands) => {
      await page.route(browserDesignOrigin + '/api/acceptance/tasks/' + run.taskId, route => route.fulfill({ json: response }));
      await page.route(browserDesignOrigin + '/api/projects/' + projectId + '/planning/preview/' + run.pullRequest,
        route => route.fulfill({ json: { projectId, commit: run.commit, url: run.previewUrl } }));
      await page.goto(browserDesignUrl({ ...location, tab: 'log' }));
      const open = page.locator('.dw-tab').filter({ hasText: '验收' });
      await open.click();
      const retry = page.getByRole('alert').getByRole('button', { name: '重试' });
      const heading = page.getByRole('heading', { name: 'V7 一共 1 项检查' });
      const reload = async (json: unknown) => {
        response = json;
        await Promise.all([page.waitForResponse(r => r.url().endsWith('/tasks/' + run.taskId)), retry.click()]);
      };
      for (const invalid of errors.slice(1)) {
        await retry.waitFor();
        expect(await heading.count()).toBe(0);
        await reload(invalid);
      }
      await reload({ task });
      await heading.waitFor();
      await page.getByRole('button', { name: /核对记录原文/ }).click();
      await page.getByRole('button', { name: '这项写得不对' }).click();
      const draftNote = page.locator('.dc-answer-actions textarea');
      await draftNote.fill('保留我的核对依据');
      response = errors[4];
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await retry.waitFor();
      expect(await heading.count()).toBe(0);
      expect(await draftNote.count()).toBe(0);
      await reload({ task });
      await heading.waitFor();
      expect(await draftNote.inputValue()).toBe('保留我的核对依据');
      await page.locator('.dw-tab').filter({ hasText: '记录' }).click();
      await page.locator('.dw-tab[aria-current=true]').filter({ hasText: '记录' }).waitFor();
      expect(commands).toHaveLength(0);
    }, { viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' });
  }, 30_000);

  it.each([false, true])('A-61 已关联 PR 可直接开始，只在有明确人工要求时自动带入人工（%s）', async human => {
    const acceptance = human ? [...version.acceptance, legacyAcceptanceVersion.acceptance[0]] : version.acceptance;
    const withRules = { ...draft, versions: [{ ...version, acceptance }], knownIssues: [] };
    await withDesignBrowser(() => ({ ...input, designs: [withRules] }), async (page, commands) => {
      await page.goto(browserDesignUrl(location));
      await tabs(page).waitFor();
      const methods = await tabs(page).getByRole('tab').evaluateAll(elements =>
        elements.map(tab => tab.getAttribute('data-check')).filter(id => id !== 'overview').sort());
      expect(methods).toEqual(human ? ['compare', 'human', 'regress', 'smoke'] : ['compare', 'regress', 'smoke']);
      const overview = page.getByRole('tabpanel', { name: /^总览/ });
      expect(await page.getByText(/已从 V\d+ 改为实施/).count()).toBe(0);
      expect(await overview.getByRole('spinbutton').count()).toBe(0);
      expect(await overview.getByRole('combobox', { name: /PR|环境/ }).count()).toBe(0);
      const start = overview.getByRole('button', { name: /^(开始|开始验收)$/ });
      await start.waitFor();
      expect(await start.isEnabled()).toBe(true);
      expect(commands).toHaveLength(0);
      await start.click();
      await expect.poll(() => commands.length).toBe(1);
      expect(commands[0]).toMatchObject({
        type: 'acceptance.start', designId: draft.id, version: version.version, pullRequest: draft.pullRequest,
      });
    });
  }, 20_000);

  it.each([
    { check: 'flow', initial: '流程', choice: '历史易错', target: 'regress' },
    { check: 'smoke', initial: '冒烟', choice: '流程', target: 'flow' },
  ])('V41 加一项检查先定要求和判法，并把同一句话交给智能体或试查（$target）', async ({ check, initial, choice, target }) => {
    const withMethod = { ...draft, enabledMethods: { [version.version]: [check] } };
    await withDesignBrowser(() => ({ ...input, designs: [withMethod] }), async (page, commands) => {
      await page.goto(browserDesignUrl({ ...location, check }));
      await page.getByRole('button', { name: '加一项检查', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '加一项检查', exact: true });
      await dialog.waitFor();
      expect(await dialog.locator('select').first().getAttribute('name')).toBe('rule');
      expect(await dialog.getByRole('radio', { name: new RegExp(`^${initial}`) }).isChecked()).toBe(true);
      await dialog.getByRole('radio', { name: new RegExp(`^${choice}`) }).check();
      if (target === 'flow') expect(await dialog.getByText('试查通过后将启用「流程」，从下一轮开始查。').isVisible()).toBe(true);
      const submit = dialog.getByRole('button', { name: '加上，先在设计稿上查一遍' });
      expect(await submit.isDisabled()).toBe(true);
      await dialog.locator('[name="expected"]').fill('列表完整可见');
      const sentence = '在「交接列表」，打开这一屏，应该看到「列表完整可见」。';
      expect(await dialog.getByText(sentence, { exact: true }).isVisible()).toBe(true);
      await dialog.getByRole('button', { name: '复制成一句话，让智能体加', exact: true }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`A-02 加一项${choice}检查：${sentence}`);
      expect(commands).toEqual([]);
      await submit.click();
      await expect.poll(() => commands.length).toBe(1);
      expect(commands[0]).toMatchObject({ type: 'acceptance.question', method: target, ruleId: 'A-02', screenId: acceptanceScreen.id,
        expected: '列表完整可见', steps: [{ action: 'expect', check: 'text', equals: '列表完整可见' }] });
    }, { permissions: ['clipboard-read', 'clipboard-write'] });
  }, 20_000);

  it('V41 换版开始查时回读换版记录、重查安排和锁定的实际构建', async () => {
    const priorVersion = version.version - 1;
    const next = { ...version, roundPreview: { total: 3, proposedReuse: 1, fromVersion: priorVersion,
      byWay: { smoke: 1, compare: 1 }, changedScreens: [acceptanceScreen.id] } };
    const upgrade = { id: 'UPG-fixture-current-round', targetVersion: version.version, status: 'active' as const,
      startedAt: at, startedBy: author.id, replaces: { id: 'UPG-fixture-prior-round', targetVersion: priorVersion } };
    const nextEntry = { ...draft, versions: [{ ...version, version: priorVersion }, next], upgrade };
    const commit = '711ff2693' + 'a'.repeat(31);
    await withDesignBrowser(() => ({ ...input, designs: [nextEntry], permissions: { ...workspace.permissions!, installedAcceptance: true } }), async (page, commands) => {
      await page.route(`**/api/projects/${projectId}/design/installed`, route => route.fulfill({ json: { projectId, commit } }));
      await page.goto(browserDesignUrl(location));
      const round = page.locator('[data-design-panel="round"]');
      await round.waitFor();
      expect(await page.getByText(`已从 V${priorVersion} 改为实施 V${version.version}，V${priorVersion} 的验收记录已保留。`).isVisible()).toBe(true);
      expect(await page.getByRole('button', { name: `撤回 V${priorVersion}`, exact: true }).isEnabled()).toBe(true);
      expect(await round.innerText()).toContain('画面重新查：交接列表');
      expect(await round.innerText()).toContain('历史易错');
      expect(await round.innerText()).toContain('和上次一致才沿用');
      expect(await round.getByText('查 PR #52 的预览', { exact: true }).isVisible()).toBe(true);
      await round.getByRole('button', { name: /改成全部重新查/ }).click();
      expect(await round.getAttribute('data-scope')).toBe('all');
      await round.getByRole('button', { name: /改成只查有变化的/ }).click();
      expect(await round.getAttribute('data-scope')).toBe('changed');
      await round.getByText('更换验收环境', { exact: true }).click();
      await round.getByRole('combobox', { name: '查哪个环境' }).selectOption('installed');
      await round.getByText('查主站 711ff26', { exact: true }).waitFor();
      await round.getByRole('button', { name: '开始', exact: true }).click();
      await expect.poll(() => commands.length).toBe(1);
      expect(commands[0]).toMatchObject({ type: 'acceptance.start', target: 'installed', scope: 'changed', commit });
    });
  }, 20_000);

  it('A-59 默认三种方式的原理、筛选和检查项顺序相同，收起原理后切换方式仍收起', async () => {
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl(location));
      const methods = [
        ['compare', '对照图', acceptanceScreen.name],
        ['smoke', '冒烟', /^交接列表/],
        ['regress', '历史易错', issue],
      ] as const;
      for (const [id, method, question] of methods) {
        const tab = tabs(page).locator(`[role="tab"][data-check="${id}"]`);
        await tab.click();
        const panel = page.locator('.dw-acceptance').getByRole('tabpanel');
        await panel.waitFor();
        expect(await tab.getAttribute('aria-selected')).toBe('true');
        const guide = panel.locator('.dc-why');
        const tools = panel.locator('.dc-tools');
        const questions = panel.locator('.dc-group').first();
        for (const label of ['查什么', '怎么做', '怎么算通过', '谁查谁判定']) {
          expect(await guide.getByText(label, { exact: true }).isVisible(), method).toBe(true);
        }
        expect(await guide.getByText('怎么做', { exact: true }).locator('xpath=following-sibling::dd[1]').getByRole('listitem').count()).toBe(3);
        expect(await tools.getByRole('group', { name: /筛选|只看/ }).isVisible()).toBe(true);
        expect(await questions.getByText(question, { exact: true }).first().isVisible(), `${method} · ${question}`).toBe(true);
        const order = await panel.locator('.dc-why, .dc-tools, .dc-group').evaluateAll(elements =>
          elements.map(element => ['dc-why', 'dc-tools', 'dc-group'].find(className => element.classList.contains(className))));
        expect(order.slice(0, 3)).toEqual(['dc-why', 'dc-tools', 'dc-group']);
        expect((await tab.textContent())?.trim()).toMatch(new RegExp(`^${method}\\s*0\\s*/\\s*[1-9]\\d*$`));
        expect(await tab.locator('svg, [role="img"]').count()).toBe(0);
      }
      const regress = page.getByRole('tabpanel', { name: /^历史易错/ });
      await regress.getByRole('button', { name: /收起原理/ }).click();
      await tabs(page).getByRole('tab', { name: /^冒烟/ }).click();
      const smoke = page.getByRole('tabpanel', { name: /^冒烟/ });
      const toggle = smoke.getByRole('button', { name: /看原理|展开原理/ });
      expect(await toggle.getAttribute('aria-expanded')).toBe('false');
      expect(await smoke.getByText('查什么', { exact: true }).isVisible()).toBe(false);

      for (const check of ['rules', 'debt']) {
        await page.goto(browserDesignUrl({ ...location, check }));
        await page.getByRole('tabpanel', { name: /^总览/ }).waitFor();
        expect(await tabs(page).getByRole('tab', { name: /^总览/, selected: true }).count()).toBe(1);
      }
    });
  }, 25_000);

  it('A-64/A-83 同一轮查询待返回时保留结论，提交漂移后明确只针对旧提交', async () => {
    const run: DesignRun = {
      id: 'RUN-fixture-preview-poll', version: version.version, pullRequest: draft.pullRequest!, commit: 'e'.repeat(40), createdAt: at,
      previewUrl: `${browserDesignOrigin}/fixture-preview`, verdict: 'needs_evidence', cells: [], issues: {},
    };
    const previewPath = `${browserDesignOrigin}/api/projects/${projectId}/planning/preview/${run.pullRequest}`;
    const changed = 'f'.repeat(40);
    const earlier = { ...run, id: 'RUN-fixture-earlier-poll', createdAt: '2026-11-19T00:00:00.000Z', commit: changed };
    let releasePreview!: () => void;
    const previewResponse = new Promise<void>(resolve => { releasePreview = resolve; });
    let requests = 0;
    await withDesignBrowser(() => ({ ...input, designs: [{ ...draft, runs: [earlier, run] }] }), async (page, commands) => {
      await page.clock.install();
      await page.route(previewPath, async route => {
        const initial = ++requests === 1;
        if (!initial) await previewResponse;
        return route.fulfill({ json: { projectId, url: run.previewUrl, ...(initial ? {} : { commit: changed }) } });
      });
      try {
        await page.goto(browserDesignUrl({ ...location, run: run.id }));
        const overview = page.getByRole('tabpanel', { name: /^总览/ });
        const blocked = overview.getByText(/预览提交没核对上|还没核对上真实页面/).first();
        const sign = overview.getByRole('button', { name: '签收', exact: true }).and(overview.locator(':enabled'));
        await blocked.waitFor();
        expect(requests).toBe(1);
        const reload = page.waitForRequest(previewPath);
        await page.clock.fastForward(30_000);
        await reload;
        await page.clock.runFor(64);
        expect(new URL(page.url()).searchParams.get('run')).toBe(run.id);
        expect(new URL(page.url()).searchParams.get('version')).toBe(String(run.version));
        expect(requests).toBe(2);
        expect(await blocked.isVisible()).toBe(true);
        expect(await sign.count()).toBe(0);

        const history = overview.locator('select').filter({ has: page.locator(`option[value="${earlier.id}"]`) });
        const summary = history.locator('xpath=ancestor::details[not(@open)][1]/summary');
        if (await summary.count()) await summary.click();
        await history.selectOption(earlier.id);
        await page.waitForURL(url => url.searchParams.get('run') === earlier.id);
        expect(await blocked.isVisible()).toBe(false);
        expect(await sign.count()).toBe(0);
        await history.selectOption(run.id);
        await page.waitForURL(url => url.searchParams.get('run') === run.id);
        releasePreview();
        await overview.getByText(/旧提交|(?:预览|真实页面)已(?:经)?更新到/).first().waitFor();
        expect(await overview.getByText(new RegExp(changed.slice(0, 8))).first().isVisible()).toBe(true);
        expect(await blocked.isVisible()).toBe(false);
        expect(await sign.count()).toBe(0);
        expect(commands).toHaveLength(0);
      } finally {
        releasePreview();
      }
    });
  }, 25_000);
});

describe('V17 交付工作区', () => {
  it('从设计库进入交付可在两个入口复制同一实施基线和当前实例深链', async () => {
    const input = { ...workspace, designs: [bound] };
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl());
      await page.getByRole('link', { name: boundTitle, exact: true }).click();
      const header = page.locator('.dw-draft-actions');
      await header.waitFor();
      const copy = header.getByRole('button', { name: '复制实现提示词', exact: true });
      expect(await copy.count()).toBe(1);
      expect(await copy.getAttribute('data-action')).toBe('copy-build-prompt');
      expect(await page.getByRole('combobox', { name: '稿件版本' }).inputValue()).toBe('2');
      await copy.click();
      const link = await checkCopiedBuildPrompt(page, bound.id, 1);
      expect(await copy.getAttribute('data-copied')).toBe('true');
      expect(await copy.locator('.lucide-check').count()).toBe(1);
      expect(await header.getByRole('status').textContent()).toBe('已复制 V1 实现提示词');
      expect(await page.getByText('已复制 V1 实现提示词。', { exact: true }).count()).toBe(0);
      await expect.poll(() => copy.getAttribute('data-copied'), { timeout: 3000 }).toBe(null);
      expect(await copyBuildPromptFromDesignInfo(page, bound.id, 1)).toBe(link);
      await page.goto(link);
      expect(await page.getByRole('combobox', { name: '稿件版本' }).inputValue()).toBe('1');
      expect(await page.getByRole('navigation', { name: '稿件标签' }).getByRole('button', { name: /^交付/ }).getAttribute('aria-current')).toBe('true');
      expect(commands).toHaveLength(0);
    }, { permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  }, 35_000);

  it('复制实现提示词优先使用锁定升级目标，浏览最新版和历史版均指向同一获准版本', async () => {
    const draft: DesignEntry = { ...bound, versions: [...bound.versions, { ...second, version: 3 }],
      upgrade: { id: 'UPG-fixture-handoff', fromVersion: 1, targetVersion: 2, startedAt: at, startedBy: author.id, status: 'active' } };
    const input = { ...workspace, designs: [draft] };
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl({ design: draft.id, version: '3', tab: 'delivery' }));
      const copy = page.locator('[data-action="copy-build-prompt"]');
      const version = page.getByRole('combobox', { name: '稿件版本' });
      await copy.waitFor();
      expect(await version.inputValue()).toBe('3');
      await copy.click();
      const link = await checkCopiedBuildPrompt(page, draft.id, 2);
      expect(await copyBuildPromptFromDesignInfo(page, draft.id, 2)).toBe(link);

      await version.selectOption('1');
      await page.waitForURL(url => url.searchParams.get('version') === '1');
      expect(await version.inputValue()).toBe('1');
      await page.evaluate(() => navigator.clipboard.writeText('fixture clipboard reset'));
      await copy.click();
      expect(await checkCopiedBuildPrompt(page, draft.id, 2)).toBe(link);
      expect(await copyBuildPromptFromDesignInfo(page, draft.id, 2)).toBe(link);
      expect(commands).toHaveLength(0);
    }, { permissions: ['clipboard-read', 'clipboard-write'], reducedMotion: 'reduce' });
  }, 30_000);

  it('待定稿只能复制当前稿件的验收和续版提示词，并告知应由有权评审人定稿', async () => {
    const input = { ...workspace, designs: [{ ...unbound, reviewers: [author] }],
      permissions: { ...workspace.permissions, actorId: 'fixture-other-member' } };
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl({ design: unbound.id, version: '1', tab: 'delivery' }));
      const copy = page.getByRole('button', { name: '复制实现提示词', exact: true });
      await copy.waitFor();
      expect(await copy.isDisabled()).toBe(true);
      await copy.getByText('待定稿', { exact: true }).waitFor();
      const header = page.locator('.dw-head--draft');
      const explanation = [await copy.getAttribute('title'), await copy.getAttribute('aria-description'), await header.innerText()].join(' ');
      expect(explanation).toMatch(/先.*?(?:实施基线|实施版本|升级目标)/);
      const info = page.getByLabel('更多稿件操作', { exact: true });
      await info.click();
      const guide = page.locator('[data-design-panel="design-info"] .dw-skill-guide');
      expect(await guide.getByRole('listitem').filter({ has: page.getByText('实现', { exact: true }) }).innerText())
        .toMatch(/有权评审人.*定为实施基线/);
      expect(await guide.getByRole('button', { name: /帮我实现/ }).count()).toBe(0);
      expect(await page.locator('.dw-info-panel').getByRole('button', { name: '定为实施基线', exact: true }).count()).toBe(0);
      const followUps = [`/cds 跑 ${unbound.id} V1 的验收`, `/cds 改 ${unbound.id} V1 的设计`];
      expect(await guide.locator('code').allTextContents()).toEqual(followUps);
      for (const command of followUps) {
        await guide.getByRole('button', { name: `复制「${command}」`, exact: true }).click();
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command);
      }
      await info.click();
      const tabs = page.getByRole('navigation', { name: '稿件标签' });
      for (const [tab, name] of [['accept', '验收'], ['log', '记录']]) {
        await tabs.getByRole('button', { name, exact: true }).click();
        await page.waitForURL(url => url.searchParams.get('tab') === tab);
        expect(await page.locator('[data-action="copy-build-prompt"]').count()).toBe(0);
      }
      expect(commands).toHaveLength(0);
    }, { permissions: ['clipboard-read', 'clipboard-write'], reducedMotion: 'reduce' });
  }, 30_000);

  it('375px 触屏可从设计库进入交付并复制实现提示词', async () => {
    const input = { ...guidedWorkspace, designs: [guidedDraft] };
    const css = await layoutStyles(design(`&design=${guidedDraft.id}&tab=delivery`, input), draftHeaderStyles);
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl());
      await applyFixtureStyles(page, css);
      await page.getByRole('link', { name: guidedVersion.title, exact: true }).tap();
      expect(await page.evaluate(() => ({ width: innerWidth, touch: navigator.maxTouchPoints }))).toEqual({ width: 375, touch: 1 });
      const copy = page.getByRole('button', { name: '复制实现提示词', exact: true });
      await copy.waitFor();
      const box = await copy.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(375);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(376);
      await copy.tap();
      await checkCopiedBuildPrompt(page, guidedDraft.id, 1);
      expect(commands).toHaveLength(0);
    }, { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true,
      permissions: ['clipboard-read', 'clipboard-write'], reducedMotion: 'reduce' });
  }, 35_000);

  it('浏览器拒绝自动复制时两个入口均提供可选中的同一命令和深链', async () => {
    const input = { ...workspace, designs: [bound] };
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator.clipboard, 'writeText', { value: async () => {
          throw new DOMException('Fixture denied clipboard write', 'NotAllowedError');
        } });
        Object.defineProperty(document, 'execCommand', { value: () => false });
      });
      await page.goto(browserDesignUrl({ design: bound.id, version: '2', tab: 'delivery' }));
      const command = `/cds-build 帮我实现 ${bound.id} V1`;
      const copy = page.getByRole('button', { name: '复制实现提示词', exact: true });
      const copyFromGuide = page.getByRole('button', { name: `复制「${command}」`, exact: true });
      const dialog = page.getByRole('dialog', { name: '实现提示词' });
      const prompt = dialog.getByRole('textbox', { name: '实现提示词' });
      const expected = `${command}\n${browserDesignUrl({ design: bound.id, version: '1', tab: 'delivery' })}`;
      for (const trigger of [copy, copyFromGuide]) {
        if (trigger === copyFromGuide) await page.getByLabel('更多稿件操作', { exact: true }).click();
        await trigger.click();
        await dialog.getByText(/请选择下方文字手动复制/).waitFor();
        expect(await prompt.inputValue()).toBe(expected);
        await prompt.focus();
        expect(await prompt.evaluate((node: HTMLTextAreaElement) => node.selectionStart === 0 && node.selectionEnd === node.textLength)).toBe(true);
        // 弹窗内容先挂载，再由焦点管理接管键盘。等到首帧就绪后只按一次 Esc。
        await expect.poll(() => dialog.evaluate(el => el.matches(':focus-within'))).toBe(true);
        await dialog.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
      }
      expect(await page.getByText(/已复制 V1 实现提示词/).count()).toBe(0);
      expect(commands).toHaveLength(0);
    }, { reducedMotion: 'reduce' });
  }, 30_000);

  it('打开稿件先看画面和这一屏，同时保留旧链接的全文入口', () => {
    const query = `&design=${historyDraft.id}&version=2`;
    const initial = design(query, historyWorkspace);
    const navigation = initial.match(/<nav\b[^>]*aria-label="稿件标签"[^>]*>(.*?)<\/nav>/)?.[1] ?? '';
    expect([...navigation.matchAll(/<button\b/g)]).toHaveLength(3);
    expect(initial).toContain('aria-label="这一屏的需求、说明、反馈和资料"');
    expect(initial).toContain(currentScreen.name);
    expect(initial).not.toContain('data-full-view="need"');
    expect(design(query + '&tab=need', historyWorkspace)).toContain('data-full-view="need"');
    expect(design(query + '&tab=spec', historyWorkspace)).toContain('data-full-view="notes"');
    expect(design(query + '&tab=delivery&part=feedback', historyWorkspace)).toContain('class="dr-delivery"');
    expect(design(query + '&tab=delivery&side=off', historyWorkspace)).toContain('data-action="side-open"');
  });

  it('跨版讨论以最新发言首句作标题，旧标题只在原话入口展示并优先读本版说明', () => {
    const current = { ...historyDraft.versions[1], note: '已增加回到项目的入口',
      highlights: { ...historyDraft.versions[1].highlights, why: '此前找不到项目' } } as DesignVersion;
    const feedback = { ...previousFeedback, title: '请复核旧版入口', replies: [
      { author, at: current.createdAt, body: '关联入口', revision: 2 },
      { author, at: '2030-01-02T00:00:00.000Z', body: '## 新的说明在设置中。仍需核对原始依据。' },
    ] };
    const draft = { ...historyDraft, frozen: 2, versions: [historyDraft.versions[0], current], feedback: [feedback] };
    const html = design(`&design=${draft.id}&version=2&tab=log`, { ...historyWorkspace, designs: [draft] });
    expect(html).toContain(current.note);
    expect(html.match(/新的说明在设置中/g)).toHaveLength(2); // 记录标题与时间导航
    expect(html).not.toContain('仍需核对原始依据');
    expect(html).toContain(feedback.title);
    expect(html).toMatch(/<h2><button[^>]*>V2 · 新的说明在设置中<\/button>/);
    expect(html).not.toMatch(/<h2><button[^>]*>请复核旧版入口/);
    const paired = ['画布', '菜单'].map((part, i) => ({ ...feedback, id: 'thread-' + i,
      replies: [{ author, at: current.createdAt, body: 'V2 已经核对了项目工作区的桌面和手机入口布局及' + part, revision: 2 }] }));
    const nav = design(`&design=${draft.id}&version=2&tab=log`, { ...historyWorkspace, designs: [{ ...draft, feedback: paired }] })
      .split('<aside>').at(-1)!;
    expect(nav).toContain('及画布');
    expect(nav).toContain('及菜单');
    expect(nav).not.toContain('V2 · V2');
  });

  it('同版重新实施时，原实施轮次的签收不能代替本轮验收', () => {
    const run: DesignRun = { id: 'run-old', version: 2, target: 'installed', createdAt: at, upgradeId: 'upgrade-one',
      commit: first.sourceCommit, previewUrl: 'https://example.invalid', cells: [], verdict: 'passed', issues: {},
      signed: { by: author.id, at, verdict: 'passed' } };
    const log = (id: string) => design(`&design=${historyDraft.id}&version=2&tab=log`, {
      ...historyWorkspace, designs: [{ ...historyDraft, frozen: 2, runs: [run],
        upgrade: { id, targetVersion: 2, startedAt: at, startedBy: author.id, status: 'active' } }],
    });
    expect(log('upgrade-one')).toContain('本轮已签收');
    const restarted = log('upgrade-two');
    expect(restarted).not.toContain('本轮已签收');
    expect(restarted).toContain('实施中，尚未验收');
  });

  it('给定实际签收版本时显示与实施基线的差值，记录默认展示关键决策并可切换版本视图', () => {
    const draft = { ...historyDraft, frozen: 2, implementedVersion: 1, versionGap: { direction: 'behind' as const, count: 1 } };
    const input = { ...historyWorkspace, designs: [draft] };
    const html = design(`&design=${draft.id}&tab=log`, input);
    expect(html).toContain('已实现 V1');
    expect(html).toContain('落后 1 版');
    expect(html).toContain('按版本');
    expect(html).toContain(previousFeedback.title);
    expect(html).toContain('反馈');
    expect(html).toContain('关键决策');
    expect(html).toContain('data-view="key"');
    const timeline = design(`&design=${draft.id}&tab=log&log=timeline`, input);
    expect(timeline).toContain('data-next');
    expect(design(`&design=${draft.id}&tab=log&log=versions`, input)).toContain('class="dr-top"');
    expect(timeline).toContain('反馈和资料');
    expect(design(`&design=${draft.id}&tab=diff`, input))
      .toMatch(/<select[^>]*aria-label="稿件版本"[^>]*disabled/);
  });

  it('需求全文读取实际交接条款并显示每项结果和缺口', () => {
    const designKey = 'fixture/requirements';
    const rule = { id: 'A-17', rule: '可关闭设置', priority: 'normal' as const, how: 'measure' as const,
      screenId: currentScreen.id, slots: ['desktop-light'] as const, requirementRef: '1' };
    const draft = { ...historyDraft, designKey, versions: [first, { ...historyDraft.versions[1], acceptance: [rule] }] };
    const requirements: DesignRequirement[] = [{ designKey, planId: 'PLN-real', planVersion: 2, proposalId: 'PRO-real',
      sharedAt: at, title: '交接的需求',
      requirements: '## 业务规则与验收\n\n1. 保持 **设置可关闭**。\n2. 保留旧设置。' }];
    const html = design(`&design=${draft.id}&tab=delivery&full=need`, { ...historyWorkspace, requirements, designs: [draft] });
    expect(html).toContain('PLN-real V2');
    expect(html).toContain('2 条里 1 条没有验收');
    expect(html).toContain('A-17');
    expect(html).toContain('未运行');
    expect(html).toContain('<strong>设置可关闭</strong>');
  });

  it('未定稿也能从总览和直链查看测量、截图与人工的全部验收项', async () => {
    const declarations = [
      { id: 'A-01', rule: '工具栏在窄屏内完整显示', expected: '所有按钮均位于视口内。', how: 'measure' },
      { id: 'A-02', rule: '确认后的状态和对照图一致', expected: '按同一视口检查确认完成。', how: 'screenshot' },
      { id: 'A-03', rule: '读者能找到页面帮助', expected: '可以从页头打开帮助。', how: 'human' },
    ] as const;
    const rules: DesignVersion['acceptance'] = declarations.map(row => ({ ...row, screenId: currentScreen.id,
      priority: 'normal', slots: ['desktop-light'] }));
    const draft: DesignEntry = { ...unbound, versions: [{ ...unbound.versions[0], screens: [currentScreen], acceptance: rules,
      handoff: { status: 'missing-plan' }, goals: [{ id: 'G-01', goal: '读者能使用工具栏', doneWhen: '三项检查有结果。', items: rules.map(rule => rule.id) }],
    }] };
    const overview = { design: draft.id, version: '1', tab: 'accept' };
    const input = { ...workspace, designs: [draft] };
    const css = await layoutStyles(design(`&design=${draft.id}&version=1&tab=accept&check=rules`, input), draftStyles);
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl(overview));
      const tablist = page.getByRole('tablist', { name: '验收手段' });
      await tablist.getByRole('tab', { name: /全部验收项/ }).waitFor();
      await page.locator('[data-stage=items]').click();
      await page.waitForURL(url => url.searchParams.get('check') === 'rules');

      async function checkRules() {
        const panel = page.getByRole('tabpanel', { name: /全部验收项/ });
        await panel.getByRole('heading', { name: /全部验收项/ }).waitFor();
        expect(await panel.locator('li[data-rule]').count()).toBe(rules.length);
        for (const rule of rules) {
          const line = panel.locator(`li[data-rule="${rule.id}"]`);
          await line.waitFor({ state: 'visible' });
          expect(await line.innerText()).toContain(rule.expected);
        }
        const counts = await panel.locator('[data-item=rules] .dw-dl-factline').innerText();
        for (const label of ['测量 1', '截图 1', '人工 1']) expect(counts).toContain(label);
      }

      await checkRules();
      for (const [width, height] of [[1280, 800], [375, 812]] as const) {
        await page.setViewportSize({ width, height });
        await page.goto(browserDesignUrl({ ...overview, check: 'rules' }));
        await applyFixtureStyles(page, css);
        await checkRules();
        await checkAcceptanceLayout(page, `rules-${width}`);
      }
      expect(commands).toHaveLength(0);
    });
  }, 30_000);

  it('记录页和验收页的旧验收提醒只在稿件操作中出现，保留跳转和消除入口', async () => {
    const draft: DesignEntry = { ...unbound, frozen: 1, runs: [{
      id: 'RUN-previous', version: 1, target: 'installed', commit: 'b'.repeat(40), createdAt: at, verdict: 'failed',
      previewUrl: 'https://preview.fixture.invalid', issues: {},
      cells: [{ itemId: 'A-01', slot: 'desktop-light', status: 'failed', actual: '待检查' }],
    }] };
    await withDesignBrowser(() => ({ ...workspace, designs: [draft] }), async (page, commands) => {
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 812 });
        await page.goto(browserDesignUrl({ design: draft.id, tab: 'log' }));
        const strip = page.getByTestId('design-quick-status-strip');
        await strip.waitFor({ state: 'attached' });
        expect(await strip.count()).toBe(1);
        expect(await strip.isVisible()).toBe(false);
        expect(await page.locator('.dw-tablinks').innerText()).toContain('1 项未过');
        await page.locator('summary[data-action="design-info"]').click();
        expect(await strip.getByTestId('dismiss-status-reminder-btn').isVisible()).toBe(true);
        await strip.getByTestId('quick-status-jump-accept-btn').click();
        await page.waitForURL(url => url.searchParams.get('tab') === 'accept' && url.searchParams.get('version') === '1');
        expect(await page.locator('details[data-design-panel="design-info"][open]').count()).toBe(0);
        await strip.waitFor({ state: 'attached' });
        expect(await strip.isVisible()).toBe(false);
        await page.locator('summary[data-action="design-info"]').click();
        expect(await strip.getByTestId('dismiss-status-reminder-btn').isVisible()).toBe(true);
        expect(await strip.getByTestId('quick-status-jump-accept-btn').count()).toBe(0);
      }
      expect(commands).toHaveLength(0);
    });
  }, 30_000);

  it('主稿和专项稿可以在手机与桌面往返，不把当前版本或控制权传给对方', async () => {
    const parent: DesignEntry = { ...unbound, relations: { children: [{
      designId: 'DSN-51DE0000', title: '独立专项', latestVersion: 5, targetVersion: 4,
      handoff: { role: '实现智能体', received: true },
    }] } };
    const child: DesignEntry = { ...unbound, id: 'DSN-51DE0000',
      parentLink: { parentId: parent.id, revision: 1 }, relations: { children: [],
        parent: { designId: parent.id, title: '主工作区', latestVersion: 1, targetVersion: null } } };
    const input = { ...workspace, designs: [parent, child] };
    await withDesignBrowser(() => input, async (page, commands) => {
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 812 });
        await page.goto(browserDesignUrl({ design: parent.id, version: '1', tab: 'log' }));
        for (const [id, name] of [[child.id, '独立专项'], [parent.id, '主工作区']]) {
          const menu = page.locator('details[data-design-panel="design-info"]');
          if (!await menu.evaluate((node: HTMLDetailsElement) => node.open)) await menu.locator('summary').first().click();
          const links = menu.getByRole('navigation', { name: '关联稿件' });
          if (id === child.id) expect(await links.innerText()).toContain('实现智能体 · 已接收');
          const action = links.getByRole('link', { name: new RegExp(name) });
          await action.click();
          await page.waitForURL(url => url.searchParams.get('design') === id);
          const params = new URL(page.url()).searchParams;
          expect(Object.fromEntries(params)).toEqual({ project: projectId, design: id, tab: 'log' });
        }
      }
      expect(commands).toHaveLength(0);
    });
  }, 30_000);

  it('从更多操作打开交接检查会关掉浮层并能回到原稿件', async () => {
    const draft: DesignEntry = { ...unbound, versions: [{ ...unbound.versions[0], screens: [currentScreen],
      handoff: { status: 'missing-plan' } }] };
    const input = { ...workspace, designs: [draft] };
    await withDesignBrowser(() => input, async page => {
      const more = page.getByLabel('更多稿件操作', { exact: true });
      const menu = page.locator('details[data-design-panel="design-info"]');
      const frame = page.locator('.dw-single .dw-frame');
      for (const [width, height, linked] of [[1280, 800, false], [375, 812, true]] as const) {
        await page.setViewportSize({ width, height });
        await page.goto(browserDesignUrl({ design: draft.id, version: '1', ...(linked ? { panel: 'design-info' } : {}) }));
        await more.waitFor({ state: 'visible' });
        // 样式加载前，画布也要以自己的容器定位，避免覆盖稿件页头。
        await expect.poll(() => frame.evaluate((node: HTMLElement) => node.offsetParent === node.parentElement)).toBe(true);
        if (!linked) await more.click();
        await menu.getByRole('button', { name: '查看交接检查' }).click();
        await page.waitForURL(url => url.searchParams.get('part') === 'handoff');
        await page.getByRole('region', { name: '交接检查', exact: true }).waitFor();
        expect(await menu.evaluate((node: HTMLDetailsElement) => node.open)).toBe(false);
        expect(new URL(page.url()).searchParams.get('panel')).toBeNull();
        await page.getByRole('button', { name: '回到画面', exact: true }).click();
        await expect.poll(() => more.evaluate(node => document.activeElement === node)).toBe(true);
      }
    });
  }, 30_000);

  it('机器忙的交接检查写明自动再试的时间，不让人点；缺真实模型时写出缺哪几处', async () => {
    const receipt = { id: 'check', policy: 'prototype-v1' as const, binding: 'f'.repeat(64), checkedAt: '2026-12-05T01:00:00Z' };
    const row = { caseId: 'open', title: '打开方向', screenId: currentScreen.id, ruleIds: ['A-01'], theme: 'light' as const };
    const steps = [{ action: 'click' as const, selector: '#open' }];
    let handoff: NonNullable<DesignVersion['handoff']> = { ...receipt, status: 'unavailable', retryAt: '2026-12-05T01:02:00Z',
      cases: [{ ...row, status: 'unavailable', code: 'runtime', owner: 'cds', message: designHandoffFailureMessages.runtime }] };
    const input = () => ({ ...workspace, designs: [{ ...unbound, versions: [{ ...unbound.versions[0], screens: [currentScreen], handoff,
      handoffPlan: { cases: [{ id: 'open', title: '打开方向', screenId: currentScreen.id, ruleIds: ['A-01'], theme: 'light' as const, steps }] } }] }] });
    await withDesignBrowser(input, async page => {
      await page.goto(browserDesignUrl({ design: unbound.id, version: '1', tab: 'delivery', part: 'handoff' }));
      const panel = page.getByRole('region', { name: '交接检查', exact: true });
      await panel.getByText('自动再试').waitFor();
      expect(await panel.innerText()).toMatch(/机器忙，还没查完[\s\S]*\d{2}:\d{2} 自动再试[\s\S]*不算稿件的问题/);
      expect(await panel.getByRole('button', { name: '重新检查' }).count()).toBe(0);
      handoff = { ...receipt, status: 'missing-model', gaps: ['三个方向', '放开了想'], cases: [{ ...row, status: 'passed' }] };
      await page.reload();
      await panel.getByText('三个方向、放开了想').waitFor();
      expect(await panel.getByRole('status').innerText()).toBe('还没用真实模型跑过');
    });
  }, 30_000);

  it('无分手段计划的对照图直链呈现程序缩略图和未取实拍状态', async () => {
    const desktop = historyScreen('comparison-desktop', '桌面对照样例');
    const phone: DesignScreen = { ...historyScreen('comparison-phone', '手机对照样例'), viewport: 'phone' };
    const artifactId = 'fixture-comparison-reference';
    const renders: DesignThumbnailStatus['renders'] = Object.fromEntries([desktop, phone].map(screen => [screen.id,
      { light: { id: artifactId, sha256: 'c'.repeat(64) }, dark: { id: artifactId, sha256: 'c'.repeat(64) } },
    ]));
    const draft: DesignEntry = { ...unbound, versions: [{ ...unbound.versions[0], screens: [desktop, phone] }] };
    const input = { ...workspace, designs: [draft] };
    const css = await layoutStyles(design(`&design=${draft.id}&version=1&tab=accept&check=compare`, input), draftStyles);
    await withDesignBrowser(() => input, async (page, commands) => {
      const reads: URLSearchParams[] = [];
      await page.route(url => url.pathname === `/api/projects/${projectId}/design` && url.searchParams.get('view') === 'thumbnails', route => {
        reads.push(new URL(route.request().url()).searchParams);
        return route.fulfill({ json: { designId: draft.id, version: 1, state: 'ready', total: 4, completed: 4, renders } });
      });
      await page.route(`**/design/artifacts/${artifactId}`, route => route.fulfill({ contentType: 'image/png', body: thumbnailPng }));
      const variants = [{ width: 1280, height: 800, screen: desktop }, { width: 375, height: 812, screen: phone }];
      for (const { width, height, screen } of variants) {
        await page.setViewportSize({ width, height });
        await page.goto(browserDesignUrl({ design: draft.id, version: '1', tab: 'accept', check: 'compare' }));
        await applyFixtureStyles(page, css);
        const tab = page.getByRole('tab', { name: '对照图' });
        await tab.waitFor();
        expect(await tab.getAttribute('aria-selected')).toBe('true');
        const table = page.getByRole('table', { name: '逐画面对照' });
        const row = table.locator(`[data-screen="${screen.id}"]`);
        const image = row.getByRole('button', { name: `看 ${screen.name} 对照图` }).locator('img');
        await image.waitFor();
        await image.scrollIntoViewIfNeeded();
        const imageWidth = await image.evaluate(async node => {
          const png = node as HTMLImageElement;
          await png.decode();
          return png.naturalWidth;
        });
        expect(imageWidth).toBe(1);
        await row.getByText('缺实拍', { exact: true }).waitFor();
        await row.getByText('未运行', { exact: true }).waitFor();
        await checkAcceptanceLayout(page, `comparison-${width}`);
        await row.getByRole('button', { name: `逐项对图 · ${screen.name}` }).click();
        const dialog = page.getByRole('dialog', { name: new RegExp(screen.name) });
        await dialog.getByRole('img', { name: /对照图 · 稿件/ }).waitFor();
        expect(await dialog.getByRole('button', { name: '叠加' }).isDisabled()).toBe(true);
        // 弹窗内容先挂载，再由焦点管理接管键盘。等到首帧就绪后只按一次 Esc。
        await expect.poll(() => dialog.evaluate(el => el.matches(':focus-within'))).toBe(true);
        await dialog.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
      }
      expect(reads.length).toBeGreaterThanOrEqual(2);
      expect(reads.every(query => query.get('designId') === draft.id && query.get('version') === '1')).toBe(true);
      expect(commands).toHaveLength(0);
    });
  }, 30_000);

  it('对照图共用程序取图状态并能重试或打开原型', async () => {
    const screens = [historyScreen('retry-overview', '对照概览'), historyScreen('retry-details', '对照详情')]
      .map(screen => ({ ...screen, themes: ['light' as const] }));
    const version = { ...unbound.versions[0], screens };
    const draft = { ...unbound, versions: [version] };
    const input = { ...workspace, designs: [draft] };
    const api = `/api/projects/${projectId}/design`;
    const renders: DesignThumbnailStatus['renders'] = {};
    let state: DesignThumbnailStatus['state'] = 'running';
    let canReview = false;
    await withDesignBrowser(() => ({ ...input, permissions: { ...input.permissions, review: canReview } }), async (page, commands) => {
      await page.route(url => url.pathname === api && url.searchParams.get('view') === 'thumbnails', route => {
        const query = new URL(route.request().url()).searchParams;
        expect(query.get('designId')).toBe(draft.id);
        expect(query.get('version')).toBe('1');
        return route.fulfill({ json: { designId: draft.id, version: 1, state, total: 2, completed: Object.keys(renders).length,
          renders } satisfies DesignThumbnailStatus });
      });
      await page.route(url => url.pathname === api + '/commands', route => {
        commands.push(route.request().postDataJSON());
        state = 'running';
        return route.fulfill({ json: { projectId, result: { designId: draft.id, version: 1 } } });
      });
      await page.route(url => url.pathname === `${api}/artifacts/${version.prototypeId}`, route => route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: decorateDesignPrototype('<!doctype html><html><body><h1>用于复查的原型</h1></body></html>'),
      }));
      await page.route('**/design/artifacts/fixture-retry-*', route =>
        route.fulfill({ body: thumbnailPng, contentType: 'image/png' }));

      await page.goto(browserDesignUrl({ design: draft.id, version: '1', tab: 'delivery' }));
      await page.getByRole('button', { name: '全部 2 屏', exact: true }).click();
      const gallery = page.locator('.dw-gallery');
      await gallery.waitFor();
      const navigation = page.getByRole('navigation', { name: '稿件标签' });
      await navigation.getByRole('button', { name: /^验收(?:\s|$)/ }).click();
      await page.getByRole('tab', { name: '对照图' }).click();
      const section = page.getByRole('tabpanel', { name: '对照图' });
      const table = section.getByRole('table', { name: '逐画面对照' });
      const generated = section.getByRole('status').filter({ hasText: /对照图生成中.*0\/2/ });
      await table.waitFor();
      await generated.first().waitFor({ timeout: 3_000 });
      expect(await generated.count()).toBe(1);
      state = 'incomplete';

      const incomplete = section.getByRole('status').filter({ hasText: /对照图生成未完成/ });
      await incomplete.first().waitFor();
      expect(await incomplete.count()).toBe(1);
      expect(await section.getByText('对照图由设计方提供', { exact: true }).count()).toBe(0);
      expect(await table.getByText('缺对照图', { exact: true }).count()).toBe(screens.length);
      expect(await table.getByText('缺实拍', { exact: true }).count()).toBe(screens.length);
      expect(await table.getByText('未运行', { exact: true }).count()).toBe(screens.length);
      const retry = section.getByRole('button', { name: '重试生成对照图', exact: true });
      expect(await retry.count()).toBe(0);
      await section.getByRole('link', { name: '打开原型', exact: true }).click();
      await page.waitForURL(url => url.pathname === '/design' && url.searchParams.get('design') === draft.id
        && url.searchParams.get('version') === '1' && url.searchParams.get('tab') !== 'accept');
      await expect.poll(() => gallery.isVisible(), { timeout: 3_000 }).toBe(false);
      await page.locator('.dw-single .dw-frame iframe').contentFrame().getByRole('heading', { name: '用于复查的原型' }).waitFor();
      canReview = true;
      await page.goto(browserDesignUrl({ design: draft.id, version: '1', tab: 'accept', check: 'compare' }));
      await retry.waitFor();
      expect(await retry.count()).toBe(1);
      expect(commands).toHaveLength(0);
      await retry.click();
      await generated.waitFor();
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ type: 'reference.generate', designId: draft.id, version: 1 });

      for (const screen of screens) renders[screen.id] = { light: { id: 'fixture-retry-' + screen.id, sha256: 'f'.repeat(64) } };
      state = 'ready';
      await expect.poll(() => table.locator('img').count(), { timeout: 6_000 }).toBe(screens.length);
      await expect.poll(() => retry.isVisible()).toBe(false);
      expect(await table.getByText('缺实拍', { exact: true }).count()).toBe(screens.length);
      expect(await table.getByText('未运行', { exact: true }).count()).toBe(screens.length);
    });
  }, 30_000);

  it('触屏手机从缺图的对照页打开同一版本的手机单屏原型', async () => {
    const desktop = historyScreen('fallback-desktop', '缺图桌面样例');
    const phone: DesignScreen = { ...historyScreen('fallback-phone', '缺图手机样例'), viewport: 'phone' };
    const version = { ...unbound.versions[0], screens: [desktop, phone] };
    const draft = { ...unbound, versions: [version] };
    const input = { ...workspace, designs: [draft] };
    const api = `/api/projects/${projectId}/design`;

    await withDesignBrowser(() => input, async (page, commands) => {
      await page.route(url => url.pathname === api && url.searchParams.get('view') === 'thumbnails', route => route.fulfill({
        json: { designId: draft.id, version: 1, state: 'incomplete', total: 4, completed: 0, renders: {} } satisfies DesignThumbnailStatus,
      }));
      await page.route(url => url.pathname === `${api}/artifacts/${version.prototypeId}`, route => route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: decorateDesignPrototype(`<!doctype html><html><body><h1></h1><script>
          document.querySelector('h1').textContent = location.hash === '${phone.route}' ? '手机原型就绪' : '桌面原型';
        </script></body></html>`),
      }));

      await page.goto(browserDesignUrl({ design: draft.id, version: '1', tab: 'accept', check: 'compare' }));
      expect(await page.evaluate(() => ({ width: innerWidth, points: navigator.maxTouchPoints })))
        .toEqual({ width: 375, points: 1 });
      const panel = page.getByRole('tabpanel', { name: '对照图' });
      await panel.getByRole('status').filter({ hasText: /对照图生成未完成/ }).waitFor();
      await panel.getByRole('link', { name: '打开原型', exact: true }).tap();
      const frame = page.locator('.dw-single .dw-frame');
      await frame.waitFor();
      expect(await frame.getAttribute('data-screen')).toBe(phone.id);
      expect(new URL(page.url()).searchParams.get('version')).toBe('1');
      await frame.locator('iframe').contentFrame().getByRole('heading', { name: '手机原型就绪' }).waitFor();
      expect(commands).toHaveLength(0);
    }, { viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  }, 20_000);

  it('随画面显示右栏，全文关闭、右栏收起以及返回保持同一屏', async () => {
    await withDesignBrowser(() => historyWorkspace, async page => {
      await page.goto(browserDesignUrl({ design: historyDraft.id, version: '1' }));
      const side = page.getByRole('complementary', { name: '这一屏的需求、说明、反馈和资料' });
      await side.getByText('旧版首张画面', { exact: true }).waitFor();
      await page.getByRole('combobox', { name: '选择画面' }).selectOption(previousScreen.id);
      await side.getByText(previousScreen.name, { exact: true }).waitFor();
      await side.getByRole('button', { name: '看全部说明' }).click();
      const overlay = page.locator('[data-full-view="notes"]');
      await overlay.waitFor();
      await expect.poll(() => new URL(page.url()).searchParams.get('screen')).toBe(previousScreen.id);
      await page.keyboard.press('Escape');
      await overlay.waitFor({ state: 'hidden' });
      expect(await page.getByRole('combobox', { name: '选择画面' }).inputValue()).toBe(previousScreen.id);
      await side.getByRole('button', { name: '收起右栏' }).click();
      await side.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: '打开右栏' }).click();
      await side.getByText(previousScreen.name, { exact: true }).waitFor();
    });
  }, 20_000);

  it('将历史版本定为基线前填写理由，服务端收到所选版本与原基线', async () => {
    await withDesignBrowser(() => ({ ...workspace, designs: [layoutDraft] }), async (page, commands) => {
      await page.goto(browserDesignUrl({ design: layoutDraft.id, version: '1' }));
      await page.getByLabel('更多稿件操作', { exact: true }).click();
      await page.getByRole('button', { name: '定为实施基线', exact: true }).click();
      const modal = page.getByRole('dialog', { name: '将 V1 定为实施基线' });
      const confirm = modal.getByRole('button', { name: '确认实施基线' });
      expect(await confirm.isDisabled()).toBe(true);
      expect(commands).toHaveLength(0);
      await modal.getByRole('textbox', { name: '选择历史版本的理由' }).fill('复核历史版本的成员列表。');
      await confirm.click();
      await expect.poll(() => commands.length).toBe(1);
      expect(commands[0]).toMatchObject({ type: 'design.freeze', designId: layoutDraft.id, version: 1,
        expectedBaseline: 2, reason: '复核历史版本的成员列表。' });
    });
  }, 20_000);

  it('大屏是真全屏：画面铺满屏幕，控件停下就收起，动一下回来，Esc 退出', async () => {
    const input = { ...workspace, designs: [layoutDraft] };
    /* 弹窗的 Tailwind 类不在静态页里，单独列出来让样式生成；同时加载 planning.css 验证 .ep-dialog 关闭叉绝不浮出遮挡「退出大屏」 */
    const dialogClasses = '<div class="fixed left-[50%] top-[50%] z-50 flex w-full max-w-lg translate-x-[-50%] translate-y-[-50%] flex-col border border-border bg-card shadow-lg sm:rounded-lg overflow-hidden absolute right-4 top-4 z-10"></div>';
    const css = await layoutStyles(design(`&design=${layoutDraft.id}&version=4`, input) + dialogClasses, [...draftHeaderStyles, 'web/src/pages/engineering-planning/planning.css']);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl({ design: layoutDraft.id, version: '4' }));
      await applyFixtureStyles(page, css);
      await page.getByRole('button', { name: '大屏', exact: true }).click();
      const stage = page.getByRole('dialog');
      await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true);
      const canvas = (await stage.locator('.dw-canvas').boundingBox())!;
      expect([canvas.x, canvas.y, canvas.width, canvas.height].map(Math.round)).toEqual([0, 0, 1280, 800]);
      const exit = stage.getByRole('button', { name: '退出大屏', exact: true });
      expect(await exit.isVisible()).toBe(true);
      expect(await stage.getByRole('button', { name: '关闭', exact: true }).isVisible()).toBe(false);
      await expect.poll(() => stage.getAttribute('data-idle'), { timeout: 5000 }).toBe('true');
      await expect.poll(() => stage.locator('header').first().evaluate(node => getComputedStyle(node).opacity)).toBe('0');
      await page.mouse.move(4, 400); await page.mouse.move(6, 420);
      await expect.poll(() => stage.getAttribute('data-idle')).toBeNull();
      await expect.poll(() => stage.locator('header').first().evaluate(node => getComputedStyle(node).opacity)).toBe('1');
      await page.keyboard.press('Escape');
      await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
      await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);
    }, { viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  }, 25_000);

  it('交付、验收和记录切换时可见页签及原有操作保持原位', async () => {
    const input = { ...workspace, designs: [layoutDraft] };
    const details = `&design=${layoutDraft.id}&version=4&tab=`;
    await withLayout(design(details + 'delivery', input), [...draftHeaderStyles, 'web/src/pages/design-workspace/record-timeline.css'], async page => {
      const layout = async (width: number) => {
        const { titleGroup, actionGroup, headerBox } = await measureDraftHeader(page, boundTitle);
        const tabs = await page.getByRole('navigation', { name: '稿件标签' }).getByRole('button').all();
        expect(tabs).toHaveLength(3);
        const tabBoxes = await Promise.all(tabs.map(tab => tab.boundingBox()));
        expect(tabBoxes.every(box => box !== null)).toBe(true);
        return { titleGroup: width < 768 ? titleGroup : undefined, actionGroup, headerBox, tabBoxes };
      };
      for (const [width, height] of infoSizes) {
        await page.setViewportSize({ width, height });
        let initial: Awaited<ReturnType<typeof layout>> | undefined;
        for (const tab of ['delivery', 'accept', 'log']) {
          const markup = design(details + tab, input);
          await page.locator('#root').evaluate((scope, html) => { scope.innerHTML = html; }, markup);
          const current = await layout(width);
          if (width < 768 && tab === 'delivery') {
            const copy = page.getByRole('button', { name: '复制实现提示词', exact: true });
            const box = (await copy.boundingBox())!;
            const last = current.tabBoxes.at(-1)!;
            expect(box.x).toBeGreaterThanOrEqual(last.x + last.width);
            expect(box.x + box.width).toBeLessThanOrEqual(current.headerBox.x + current.headerBox.width);
            expect(Math.abs(box.y + box.height / 2 - last.y - last.height / 2)).toBeLessThanOrEqual(1);
            await copy.click({ trial: true });
          }
          if (initial) expect(current, `${width}px ${tab} 页头控件位置`).toEqual(initial);
          else initial = current;
        }
      }
    }, { reducedMotion: 'reduce' });
  }, 20_000);
});

describe('已发布的演示、评论和交付布局', () => {
  it.each(['light', 'dark'] as const)('适应缩放在 %s 主题下对齐像素，三种画布状态重新进入时连拍一致', async theme => {
    const cases = [
      { screen: historyScreen('fixture-preview', '画布预览'), query: { tab: 'preview', side: 'off' } },
      { screen: historyScreen('fixture-points', '画布要点'), query: { tab: 'delivery', pane: 'points' } },
      { screen: historyScreen('fixture-control', '画布交接'), query: { tab: 'delivery', panel: 'control' } },
    ];
    const version = { ...guidedVersion, screens: [...cases.map(scene => scene.screen), ...guidedVersion.screens.slice(1)] };
    const draft: DesignEntry = { ...guidedDraft, versions: [version], control: { state: 'idle', events: [] } };
    const input = { ...guidedWorkspace, designs: [draft] };
    const location = { design: draft.id, version: String(version.version) };
    const css = await layoutStyles(design('&' + new URLSearchParams(location), input),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/design-control.css']);
    // 复现分数尺寸和起点。用生产画布与样式渲染，原型内容来自固定样本。
    const styles = css + '.dw-canvas-slot { width: calc(100% - .625px); margin: .375px 0 0 .375px; }';
    await withDesignBrowser(() => input, async page => {
      await page.clock.setFixedTime(new Date(at));
      await page.route('**/design/artifacts/' + version.prototypeId + '?*', route => route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: decorateDesignPrototype(`<!doctype html><meta name="color-scheme" content="light dark">
          <h1>画布截图样例</h1><script>document.body.dataset.screen = location.hash;</script>`),
      }));
      const samples = [];
      for (const { screen, query } of cases) {
        const capture = async () => {
          await page.goto(browserDesignUrl({ ...location, ...query, screen: screen.id }));
          await applyFixtureStyles(page, styles);
          if (query.pane) await page.getByRole('tab', { name: '要点', exact: true }).and(page.locator('[aria-selected=true]')).waitFor();
          if (query.panel) await page.getByRole('dialog', { name: '现在谁在做' }).waitFor();
          const frame = page.locator(`.dw-single .dw-frame[data-screen="${screen.id}"][data-preview-state="ready"]`);
          const prototype = frame.locator(`iframe[src*="theme=${theme}"]`);
          await prototype.contentFrame().getByRole('heading', { name: '画布截图样例' }).waitFor();
          const png = await frame.screenshot({ animations: 'disabled', caret: 'hide' });
          const rect = await frame.evaluate(node => {
            const { left, top, width, height } = node.getBoundingClientRect();
            return { left, top, width, height };
          });
          return { rect, png };
        };
        const first = await capture();
        const second = await capture();
        samples.push({ screen: screen.id, firstFrame: first.rect, secondFrame: second.rect,
          samePng: first.png.equals(second.png) });
      }
      for (const { screen, firstFrame, secondFrame, samePng } of samples) {
        const coordinates = Object.values(firstFrame);
        expect(coordinates, screen).toEqual(coordinates.map(Math.round));
        expect(secondFrame, screen).toEqual(firstFrame);
        expect(samePng, screen).toBe(true);
      }

      await page.getByRole('combobox', { name: '缩放', exact: true }).selectOption('125');
      const frame = page.locator('.dw-single .dw-frame');
      expect(await frame.evaluate(node => ({ width: node.clientWidth, height: node.clientHeight })))
        .toEqual({ width: 1600, height: 1000 });
      await page.getByRole('combobox', { name: '缩放', exact: true }).selectOption('');
      await page.setViewportSize({ width: 1024, height: 640 });
      await expect.poll(() => frame.evaluate(node => {
        const { left, top, width, height } = node.getBoundingClientRect();
        const canvas = node.parentElement!;
        return width < 1024 && height < 640 && [left, top, width, height].every(Number.isInteger)
          && canvas.scrollWidth === canvas.clientWidth && canvas.scrollHeight === canvas.clientHeight;
      })).toBe(true);
    }, { viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', colorScheme: theme });
  }, 35_000);

  it('演示标题较长时两列缩略图和从头开始按钮均留在右栏内', async () => {
    const next = historyScreen('long-demo-step', '在快速创作的输入区域保持当前状态并打开可切换整套网页样式和模板的选择面板');
    const screens = [currentScreen, next, historyScreen('demo-result', '预览生成结果')];
    const version = { ...guidedVersion, screens, demo: screens.map(screen => ({ screen: screen.id, title: screen.name })) };
    const input = { ...guidedWorkspace, designs: [{ ...guidedDraft, versions: [version] }] };
    const markup = design(`&design=${guidedDraft.id}&version=${version.version}&screen=${currentScreen.id}`, input);
    expect(markup).toContain('data-sec="flow"');
    await withLayout(markup, draftHeaderStyles, async page => {
      const side = page.getByRole('complementary', { name: '画面、要点和评论' });
      for (const width of [2048, 1280, 1024]) {
        await page.setViewportSize({ width, height: 800 });
        const layout = await side.evaluate(panel => {
          const body = panel.querySelector('.dw-sp-body')!;
          const limits = body.getBoundingClientRect();
          return {
            horizontalOverflow: body.scrollWidth - body.clientWidth,
            cardsPastEdge: [...body.querySelectorAll('.dw-sp-thumbs button')].some(card => card.getBoundingClientRect().right > limits.right + 1),
            restartRight: body.querySelector('[data-action="demo-restart"]')!.getBoundingClientRect().right - limits.right,
          };
        });
        expect(layout.horizontalOverflow, `${width}px 右栏溢出`).toBeLessThanOrEqual(1);
        expect(layout.cardsPastEdge, `${width}px 缩略图裁切`).toBe(false);
        expect(layout.restartRight, `${width}px 从头开始按钮裁切`).toBeLessThanOrEqual(1);
      }
      await page.setViewportSize({ width: 375, height: 812 });
      const mobile = await side.locator('.dw-sp-thumbs').evaluate(list => ({
        overflow: getComputedStyle(list).overflowX, scrolls: list.scrollWidth > list.clientWidth,
        pageWidth: document.documentElement.scrollWidth,
      }));
      expect(mobile).toEqual({ overflow: 'auto', scrolls: true, pageWidth: 375 });
    });
  }, 20_000);

  it.each(['light', 'dark'] as const)('V-07 在 %s 主题下测量反馈各处的红色状态文字', async theme => {
    const feedbackBadges = `<span class="dw-fl-l2"><span class="dw-fl-stage" data-stage="returned">退回重做</span>
      <span class="dw-fl-stall" data-stall="bad">停了 8 天</span></span>`;
    const markup = `<main class="dw-workspace">
      <div class="dr-delivery">
        <button class="dw-fl-row" type="button">${feedbackBadges}</button>
        <button class="dw-fl-row" aria-current="true" type="button">${feedbackBadges}</button>
        <p class="dw-fl-head"><span class="dw-fl-hard">不好读 · 首句过长</span></p>
      </div>
      <div class="dw-cv-card"><span class="dw-cv-hand"><b class="dw-cv-stall" data-stall="bad">停了 10 天</b></span></div>
      <div class="dr-ai" data-state="returned"><span class="dr-ai-why">
        <span class="dr-stage" data-stage="returned">退回重做</span>
        <span class="dr-stall" data-stall="bad">停了 10 天，需要人介入</span>
      </span></div>
      <article class="dr-thread"><ol>
        <li><p class="dr-line"><span class="dr-act" data-act="退回">退回</span></p></li>
        <li data-before><p class="dr-line"><span class="dr-act" data-act="退回">退回</span></p></li>
        <li data-before data-dim><p class="dr-line"><span class="dr-act" data-act="退回">退回</span></p></li>
      </ol></article>
      <article class="dr-thread" data-dim>
        <span class="dr-now" data-state="returned">现在退回重做</span>
        <ol><li data-before data-dim><p class="dr-line"><span class="dr-act" data-act="重开">重开</span></p></li></ol>
      </article>
      <article class="dr-it" data-dim><span class="dr-act" data-act="退回">退回</span></article>
      <div class="dr-tokens"><button class="dr-tok" data-state="returned" aria-pressed="true" type="button"><b>1</b></button></div>
      <p class="dr-now" data-state="returned">现在退回重做</p>
    </main>`;
    const css = await layoutStyles(markup, draftHeaderStyles);
    const page = await fixturePage({ colorScheme: theme });
    try {
      await page.setContent(`<!doctype html><html data-theme="${theme}"><body>${markup}</body></html>`);
      await applyFixtureStyles(page, css);
      await page.screenshot({ animations: 'disabled' });
      const contrast = await measureDesignTextContrast(page);
      expect(contrast).toMatchObject({ measured: 16, low: 0, unknown: 0 });
      expect(contrast.lowest).toBeGreaterThanOrEqual(4.5);
    } finally {
      await page.close();
    }
  }, 20_000);

  it('同条件对照区分正常浮层和页面文字被意外覆盖', async () => {
    const page = await fixturePage();
    try {
      await page.setContent(`<html style="background:#fff"><body><main>
        <p style="position:absolute;top:30px;left:30px">稿件列表</p>
        <div id="overlay" style="position:absolute;top:20px;left:20px;width:260px;height:120px;background:#eee">
          <p style="margin-top:70px">开发流程说明</p>
        </div>
      </main></body></html>`);
      expect((await measureDesignTextContrast(page, true)).layout?.obscured).toBe(1);
      await page.locator('#overlay').evaluate(element => {
        element.setAttribute('role', 'dialog');
        element.setAttribute('aria-label', '用技能');
      });
      expect((await measureDesignTextContrast(page, true)).layout?.obscured).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('A-51 只有上次访问时间的旧稿仍可打开按版本记录', () => {
    const html = design(`&design=${guidedDraft.id}&version=18&tab=log&log=versions`, {
      ...guidedWorkspace, viewer: { lastVisitAt: '2026-11-18T00:00:00.000Z' } as DesignViewerState,
    });
    expect(html).toContain('data-log="versions"');
    expect(html).toContain('class="dr-main"');
  });

  it('A-13 反馈长列表在手机使用紧凑页头，桌面页头保持整行', async () => {
    const draft = { ...guidedDraft, feedback: Array.from({ length: 30 }, (_, index) => ({
      ...currentFeedback, id: `FDB-layout-${index}`, title: `交付反馈 ${index + 1}`,
    })) };
    const input = { ...guidedWorkspace, designs: [draft] };
    const params = { design: draft.id, version: '18', tab: 'log', log: 'delivery', part: 'feedback' };
    const markup = design('&' + new URLSearchParams(params), input);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl(params));
      await applyFixtureStyles(page, await layoutStyles(markup, [...draftHeaderStyles, 'web/src/pages/design-workspace/record-timeline.css']));
      const list = page.getByLabel('反馈列表');
      const detail = page.locator('.dw-dl-detail');
      await list.waitFor();
      const measure = () => page.locator('.dw-workspace--log').evaluate(workspace => {
        const box = (selector: string) => workspace.querySelector(selector)!.getBoundingClientRect();
        const panel = workspace.querySelector('.dr-delivery')!;
        const activeTab = workspace.querySelector<HTMLElement>('.dw-tab[aria-current=true]')!;
        const actions = document.querySelector('.dw-draft-bar')!.getBoundingClientRect();
        const header = box('.dw-head--draft');
        return { height: header.height, actions: actions.height, bottom: header.bottom, actionBottom: actions.bottom, top: header.top,
          tabs: box('.dw-draft-tabbar').height, scrolls: panel.scrollHeight > panel.clientHeight,
          gap: box('.dr-views').top - box('.dw-head--draft').bottom, underline: getComputedStyle(activeTab).borderBottomWidth,
          overflow: document.documentElement.scrollWidth - innerWidth };
      });
      const mobile = await measure();
      expect(mobile.scrolls).toBe(true);
      expect(mobile.overflow).toBe(0);
      expect(mobile.actions).toBe(48);
      expect(mobile.top).toBeGreaterThanOrEqual(mobile.actionBottom - 1);
      expect(mobile.height).toBe(mobile.tabs + 1);
      expect(mobile.bottom).toBeLessThanOrEqual(112);
      expect(mobile.underline).toBe('2px');
      expect(mobile.gap).toBe(10);
      const draftTabs = await page.getByRole('navigation', { name: '稿件标签' }).getByRole('button').all();
      expect(draftTabs).toHaveLength(3);
      for (const tab of draftTabs) await tab.click({ trial: true, timeout: 1_500 });
      expect(await detail.isVisible()).toBe(false);
      await list.getByRole('button', { name: /交付反馈 1\s/ }).click();
      await detail.getByText(currentFeedback.body, { exact: true }).waitFor();
      await detail.getByRole('button', { name: '全部反馈', exact: true }).click();
      await list.waitFor();

      await page.setViewportSize({ width: 1280, height: 800 });
      // 宽度改变时 CSS 先切到桌面，操作栏要等 resize 后才从移动顶栏移回稿件页头。
      await page.locator('.dw-head--draft > .dw-draft-bar').waitFor({ state: 'visible' });
      const desktop = await measure();
      expect(desktop.overflow).toBe(0);
      expect(desktop.height).toBe(desktop.actions + 1);
    }, { viewport: { width: 375, height: 812 }, hasTouch: true, reducedMotion: 'reduce' });
  }, 20_000);

  it('公开预览项目从设计说明进入只读记录，刷新深链不显示不可用的验收及反馈入口', async () => {
    const start = { id: 'initial', topic: 'first', kind: '提议' as const, version: 2, round: 'demo', author,
      goal: 'g', milestone: 'm', parents: [], refs: [], lead: '放在二级菜单', at: '2026-03-15T17:00:00.000Z' };
    const revision = { ...start, id: 'revised', topic: 'second', parents: [start.topic], lead: '改用直达入口',
      change: { from: start.topic, type: '替换' as const, before: start.lead, reason: '容易发现' }, at: '2026-03-17T01:00:00.000Z' };
    const earlier = { ...revision, id: 'earlier', topic: 'other', lead: '调换菜单顺序',
      change: { ...revision.change, type: '调整' as const, reason: '菜单太长' }, at: '2026-03-16T02:00:00.000Z' };
    const extra = { ...start, topic: earlier.topic, kind: '回复' as const, id: 'extra', lead: '补充说明', at: '2026-03-19T00:00:00.000Z' };
    const reply = { ...start, id: 'later', kind: '回复' as const,
      author: { ...author, kind: 'impl-agent' as const }, lead: '这里还有一条反馈', at: '2026-03-18T01:00:00.000Z' };
    const input = { ...historyWorkspace, designs: [{ ...historyDraft, recordTopics: [
      { start, latest: reply, facts: [start, reply], count: 2, next: [earlier.topic, revision.topic] },
      { start: earlier, latest: extra, facts: [earlier, extra], count: 2, next: [] },
      { start: revision, latest: revision, facts: [revision], count: 1, next: [] },
    ] }] };
    await withDesignBrowser(() => input, async page => {
      await page.route('**/api/projects?view=workspace-picker', route => route.fulfill({ json: {
        workspaceDemoProjectId: projectId, projects: [{ id: projectId, name: '只读导航' }],
      } }));
      await page.goto(browserDesignUrl({ design: historyDraft.id, version: '2' }));
      await page.getByRole('heading', { name: '设计说明' }).waitFor();
      await page.getByRole('button', { name: '查看记录' }).click();
      await page.locator('.rt').waitFor();
      expect(new URL(page.url()).searchParams.get('tab')).toBe('log');
      await page.reload();
      await page.locator('.rt').waitFor();
      const oldPlan = page.locator('.rt article').filter({ has: page.getByRole('heading', { name: reply.lead, exact: true }) });
      expect(await oldPlan.locator('h2').innerText()).toBe(reply.lead);
      expect(await oldPlan.locator(':scope > small .rt-role[data-role="实现"]').innerText()).toBe('实现人员');
      expect(await oldPlan.locator('.rt-trace-link').count()).toBe(0);
      const continuity = await oldPlan.locator('.rt-continuity').innerText();
      expect(continuity).toContain('方案不变');
      expect(continuity).toContain(revision.lead);
      expect(continuity).not.toContain(earlier.lead);
      const report = oldPlan.locator('.rt-report');
      expect(await report.innerText()).toContain('设计原提议 · 03/16');
      expect(await report.innerText()).toContain('已被替换 · ' + start.lead);
      expect(await oldPlan.locator('[data-fork]').innerText()).toContain('03/16 01:00 原提议的 2 条后续');
      const jump = page.locator('aside [data-jump="1"]');
      expect(await jump.textContent()).toBe(reply.lead + '03/18');
      expect(await jump.locator('small').innerText()).toBe('03/18');
      await page.getByRole('button', { name: '查看 03/16 01:00 原提议' }).first().click();
      const plan = page.getByRole('dialog', { name: '记录原文' });
      expect(await plan.innerText()).toContain('03/16 01:00');
      expect(await plan.innerText()).toContain(start.lead);
      await plan.getByRole('button', { name: '关闭' }).click();
      await report.click();
      expect(await plan.innerText()).toContain(start.lead);
      expect(await plan.innerText()).not.toContain(reply.lead);
      await plan.getByRole('button', { name: '关闭' }).click();
      await oldPlan.getByText('查看补充原文').click();
      const original = page.getByRole('dialog', { name: '记录原文' });
      expect(await original.innerText()).toContain(reply.lead);
      expect(await original.innerText()).toContain('03/16 01:00 原提议已替换');
      expect(await original.innerText()).toContain('这条发言尚无明确关联的验收项');
      const ids = original.locator('details');
      expect(await ids.evaluate(el => el.hasAttribute('open'))).toBe(false);
      await ids.getByText('查看关联编号').click();
      for (const label of ['目标', '里程碑', '轮次']) expect(await ids.innerText()).toContain(label);
      await original.getByRole('button', { name: '关闭' }).click();
      const change = oldPlan.locator('.rt-diff');
      expect(await change.innerText()).toContain('03/17 09:00 · 替换');
      expect(await change.innerText()).toContain('查看变更');
      expect((await oldPlan.innerText()).split(revision.lead)).toHaveLength(2);
      await change.click();
      const diff = page.getByRole('dialog', { name: '计划变更' });
      for (const text of [start.lead, revision.lead, revision.change.reason]) expect(await diff.innerText()).toContain(text);
      await diff.getByRole('button', { name: '关闭' }).click();
      expect(await page.locator('.rt [data-node="-1"]').innerText()).toContain(revision.change.reason);
      expect(await page.locator('.rt [data-node="-1"]').innerText()).toContain(revision.lead);
      expect(await page.locator('[data-proof], [data-basis], [data-log]').count()).toBe(0);
      expect(await page.getByText('前往验收').count()).toBe(0);
      await page.getByRole('button', { name: '设计说明' }).click();
      await page.getByRole('heading', { name: '设计说明' }).waitFor();
    });
  }, 20_000);

  it.each([375, 1280])('分开定位 %i 宽的原提议、两条分支和迟到补充', async width => {
    const { navigationExample } = await import('../../src/routes/preview-workspace-demo.js');
    const draft = { ...navigationExample(), readOnlyDemo: true as const, projectId };
    const root = draft.recordTopics!.find(topic => topic.next.length === 2)!;
    const title = '手机直达后，返回时仍要选中原项目';
    const body = '补充昨天的原计划。手机上也有人漏看更多菜单，改成直达后还要验证能否回到原项目。';
    expect(root.latest.lead).toBe(title + '\n' + body);
    root.next.reverse(); // 输入顺序不同，分支仍按提议时间排列。
    const input = { ...workspace, designs: [draft] };
    const css = await layoutStyles(design(`&design=${draft.id}&version=1&tab=log`, input),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/record-timeline.css']);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl({ design: draft.id, version: '1', tab: 'log' }));
      await applyFixtureStyles(page, css);
      const rows = page.locator('.rt-scroll article[data-node]:not([data-node^="-"])');
      await rows.first().waitFor();
      expect(await rows.count()).toBe(3);
      const now = page.locator('.rt [data-node="-1"]');
      const replacement = draft.recordTopics!.find(topic => topic.start.change)!.start;
      const compare = now.locator('.rt-compare');
      expect(text(await compare.innerHTML())).toContain('原方案 ' + root.start.lead + ' 选定方案 ' + replacement.lead);
      expect((await now.innerText()).split(replacement.lead)).toHaveLength(2);
      expect(await now.innerText()).toContain(draft.versions[0].note);
      expect(await page.locator('.rt footer').innerText()).toContain('当前 3 组 · 共 4 条记录');
      expect(await rows.first().locator('[data-expand]').innerText()).toContain('提议与回复');
      const branchLabel = '2 条后续提议 · 1 条回复';
      expect(await rows.first().locator('.rt-fork').innerText()).toContain(branchLabel);
      expect(await rows.first().getByRole('button', { name: branchLabel }).count()).toBe(1);
      expect(await page.locator('[data-future]').innerText()).toContain(width === 375 ? '下拉看计划' : '向上看计划');
      expect(await rows.first().locator('h2').innerText()).toBe(title);
      expect(await rows.first().locator(':scope > small .rt-role[data-role="实现"]').innerText()).toBe('实现人员');
      const continuity = await rows.first().locator('.rt-continuity').innerText();
      expect(continuity).toContain('方案不变');
      expect(continuity).toContain(replacement.lead);
      const status = '验收项 A-02 · 实现人员跟进';
      expect(await rows.first().locator('.rt-trace-link').innerText()).toContain(status);
      expect(await now.locator('h1').innerText()).toBe('实施中，尚未验收');
      const check = now.locator('[data-deployment]');
      expect(await check.innerText()).toContain('未关联部署');
      expect(await check.innerText()).toContain('2 项缺证');
      expect(await compare.innerText()).toContain('首次使用的人找不到更多菜单里的入口');
      await check.click();
      const manifest = page.getByRole('dialog', { name: '部署与证据' });
      expect(await manifest.innerText()).toContain('无法确认');
      expect(await manifest.innerText()).toContain('项目名');
      expect(await manifest.innerText()).toContain('返回时仍选中原项目');
      expect(await manifest.locator('.rt-item').count()).toBe(2);
      for (const slot of ['桌面浅色', '手机浅色']) {
        expect(await manifest.locator('.rt-cell').filter({ hasText: slot }).count()).toBe(2);
      }
      expect(await manifest.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await manifest.getByRole('button', { name: '关闭' }).click();
      const followup = now.locator('.rt-followup');
      expect(await followup.locator('.rt-role').innerText()).toBe('实现人员');
      expect(await followup.innerText()).toContain('回复 12/03 原提议 · 方案不变');
      expect(await followup.innerText()).toContain(title);
      expect(await followup.innerText()).toContain(status);
      expect(await followup.locator('[data-stage="requested"]').innerText()).toBe('仅提出验收要求');
      expect(await followup.innerText()).not.toContain('待验收');
      expect(await followup.locator('.rt-why').innerText()).toContain('证据');
      expect(await now.innerText()).not.toContain(body);
      await followup.click();
      const original = page.getByRole('dialog', { name: '记录原文' });
      expect(await original.innerText()).toContain('原提议已替换');
      expect(await original.locator('.rt-text').textContent()).toBe(root.latest.lead);
      expect(await original.locator('.rt-trace-detail').innerText()).toContain('A-02');
      await original.getByRole('button', { name: '关闭' }).click();
      expect(await now.locator('.rt-diff').innerText()).toContain('查看变更');
      await page.locator('[data-all]').click();
      expect(await rows.count()).toBe(4);
      expect(await now.locator('.rt-diff').count()).toBe(0);
      await expect.poll(() => rows.first().locator('.rt-trace-link').evaluate(el =>
        el.getBoundingClientRect().bottom <= el.closest('.rt-scroll')!.getBoundingClientRect().bottom)).toBe(true);
      await page.locator('[data-key]').click();
      await now.locator('[data-proposal]').click();
      const goals = page.getByRole('dialog', { name: '目标与计划' });
      const linkedReply = goals.locator('.rt-row').filter({ hasText: title });
      expect(await linkedReply.innerText()).toContain(status);
      await linkedReply.click();
      expect(await original.locator('.rt-text').textContent()).toBe(root.latest.lead);
      await original.getByRole('button', { name: '关闭' }).click();
      await now.locator('.rt-diff').click();
      const comparison = page.getByRole('dialog', { name: '计划变更' });
      const originals = comparison.locator('.rt-row');
      await comparison.waitFor();
      expect(await originals.count()).toBe(2);
      expect(await originals.first().innerText()).toContain(root.start.lead);
      expect(await originals.last().innerText()).toContain(replacement.lead);
      expect(await comparison.innerText()).toContain(replacement.change!.reason);
      await comparison.getByRole('button', { name: '关闭' }).click();
      await rows.first().locator('[data-fork]').click();
      const graph = page.getByRole('dialog', { name: '事件关系' });
      expect(await graph.locator('section h3').first().innerText()).toBe(root.start.lead);
      const children = graph.locator('[data-causal-branch] button');
      expect(await children.count()).toBe(2);
      const replies = graph.locator('[data-causal-branch] .rt-row');
      expect(await replies.first().innerText()).toContain('09:00');
      expect(await replies.last().innerText()).toContain('10:00');
      for (const time of ['09:00', '10:00']) {
        expect(await graph.locator('[data-causal-branch]').getByRole('button', { name: new RegExp(time) }).count()).toBe(1);
      }
      expect(await graph.locator('section').first().innerText()).toContain(title);
      const late = graph.locator('.rt-row').filter({ hasText: title });
      expect(await late.innerText()).not.toContain(body);
      expect(await late.innerText()).toContain(status);
      await late.click();
      const detail = page.locator('dialog .rt-trace-detail');
      await detail.waitFor();
      const trace = await detail.innerText();
      for (const text of ['实现人员跟进', '关联部署，按端取证', 'A-02', '返回时仍选中原项目', '桌面浅色 · 未提供实现证据', '手机浅色 · 未提供实现证据']) {
        expect(trace).toContain(text);
      }
      expect(trace).not.toContain('A-01');
      expect(await page.locator('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.getByText('返回事件关系').click();
      await graph.getByRole('button', { name: '关闭' }).click();
      const nav = page.locator('.rt aside');
      if (width === 375) {
        await page.getByRole('button', { name: '更多记录工具' }).click();
        await page.getByRole('button', { name: '时间导航' }).click();
      }
      await page.getByRole('button', { name: '查看 12/03 08:00 原提议' }).click();
      await page.getByText('定位到该事件').click();
      expect(await rows.count()).toBe(4);
      expect(await nav.locator('[data-jump] small').allTextContents()).toEqual(['12/04 11:00', '12/03 10:00', '12/03 09:00', '12/03 08:00']);
      const scroll = page.locator('.rt-scroll');
      await expect.poll(() => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop), { timeout: 4000 }).toBeLessThanOrEqual(1);
      await scroll.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      expect(await nav.locator('[aria-current=true]').textContent()).toContain('12/03 08:00');
      expect(await rows.last().locator('h2').innerText()).toContain(root.start.lead);
      expect(await rows.first().locator('h2').innerText()).toBe(title);
      expect(await rows.first().locator('.rt-continuity').innerText()).toContain(replacement.lead);
      expect(await rows.first().locator('[data-fork]').count()).toBe(0);
      expect(await rows.first().locator('.rt-trace-link').innerText()).toContain('验收项 A-02');
      expect(await rows.last().locator('.rt-trace-link').innerText()).toContain('原关联 A-01 · 原提议已替换');
      expect(await rows.nth(1).locator('.rt-trace-link').innerText()).toContain('验收项 A-01');
      await rows.last().locator('.rt-trace-link').click();
      expect(await detail.innerText()).toContain('旧方案无需再验');
      expect(await detail.innerText()).not.toContain('待验收');
      await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
      if (width === 375) {
        await page.getByRole('button', { name: '更多记录工具' }).click();
        await page.getByRole('button', { name: '时间导航' }).click();
      }
      await page.getByRole('button', { name: new RegExp('^' + title + '\\s*12/04 11:00$') }).click();
      await expect.poll(() => scroll.evaluate(el => el.querySelector('[data-node="0"]')!.getBoundingClientRect().top - el.getBoundingClientRect().top),
        { timeout: 4000 }).toBeGreaterThan(1);
      await expect.poll(() => nav.locator('[aria-current=true]').textContent()).toContain('12/04 11:00');
      await page.locator('[data-key]').click();
      expect(await rows.count()).toBe(3);
      expect(await nav.locator('[aria-current=true]').textContent()).toBe(title + '12/04');
    }, { viewport: { width, height: 800 }, reducedMotion: 'no-preference' });
  }, 30_000);

  it('记录分段保留原序号，摘要不露 Markdown，时间导航可以跨段回到原话', async () => {
    const start = { id: 'first', topic: 'topic-long', kind: '提议' as const, version: 2, round: 'demo',
      author, goal: 'g', milestone: 'm', parents: [], refs: [], lead: '目标', at };
    const facts = [start, ...Array.from({ length: 41 }, (_, i) => ({
      ...start, kind: '回复' as const, id: 'reply-' + i, lead: '更新到 **版本** ' + (i + 1) + '，核对 `main`' + (i === 39 ? '。' + '完整短句，'.repeat(20) : ''),
      at: new Date(Date.parse(at) + (i + 1) * 60_000).toISOString(),
    }))];
    const draft = { ...historyDraft, comments: [], feedback: [],
      recordTopics: [{ start, latest: facts.at(-1)!, facts, count: facts.length, next: [] }] };
    const input = { ...historyWorkspace, designs: [draft] };
    const css = await layoutStyles(design(`&design=${draft.id}&version=2&tab=log`, input),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/record-timeline.css']);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl({ design: draft.id, version: '2', tab: 'log' }));
      await applyFixtureStyles(page, css);
      await page.locator('[data-expand]').first().click();
      const thread = page.locator('.rt-reveal');
      expect(await thread.locator('[data-row]').count()).toBe(10);
      expect(await thread.innerText()).toContain('1–10 / 42');
      expect(await thread.innerText()).toContain('完整短句…');
      for (let i = 0; i < 4; i++) await thread.getByText('较早回复').click();
      expect(await thread.innerText()).toContain('41–42 / 42');
      expect(await thread.locator('[data-row]').count()).toBe(2);
      expect(await thread.getByText('较早回复').isDisabled()).toBe(true);
      await thread.getByText('较新回复').click();
      expect(await thread.innerText()).toContain('31–40 / 42');
      await page.locator('[data-key]').click();
      await page.locator('[data-all]').click();
      const body = page.locator('.rt-scroll');
      expect(await body.locator('.rt-pager small').first().innerText()).toBe('1–20 / 42');
      expect(await body.locator('[data-node="0"] h2').innerText()).toContain('版本 41，核对 main');
      expect(await body.innerText()).not.toMatch(/[*][*]|[`]/);
      await body.getByText('较早记录').first().click();
      expect(await body.locator('.rt-pager small').first().innerText()).toBe('21–40 / 42');
      await page.locator('.rt aside .rt-open-map').click();
      expect(await body.evaluate(el => getComputedStyle(el).overflowY)).toBe('hidden');
      await page.locator('dialog [data-jump="40"]').click();
      expect(await page.getByRole('dialog').count()).toBe(0);
      const row = body.locator('[data-node="40"]');
      expect(await row.evaluate(el => el.getBoundingClientRect().top < innerHeight && el.getBoundingClientRect().bottom > 0)).toBe(true);
      await row.getByText('查看原文').click();
      expect(await page.getByRole('dialog').locator('code').innerText()).toBe('main');
      await page.keyboard.press('Escape');
      expect(await body.locator('.rt-pager small').first().innerText()).toBe('41–42 / 42');
      await body.getByText('较新记录').last().click();
      expect(await body.locator('.rt-pager small').first().innerText()).toBe('21–40 / 42');
      await page.locator('[data-home]').click();
      expect(await body.locator('.rt-pager small').first().innerText()).toBe('1–20 / 42');
    }, { viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  }, 25_000);

  it.each(['reduce', 'no-preference'] as const)('时间导航页尾定位 %s 保留点击项，展开和手动滚动后可重新定位', async reducedMotion => {
    const topics = Array.from({ length: 7 }, (_, i) => {
      const start = { id: 'proposal-' + i, topic: 'topic-' + i, kind: '提议' as const, version: 2, round: 'demo',
        author, goal: 'g', milestone: 'm', parents: [], refs: [], lead: '计划 ' + i, at };
      return { start, latest: start, facts: [start], count: 1, next: [] };
    });
    const draft = { ...historyDraft, comments: [], feedback: [], recordTopics: topics };
    const input = { ...historyWorkspace, designs: [draft] };
    const css = await layoutStyles(design(`&design=${draft.id}&version=2&tab=log`, input),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/record-timeline.css']);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl({ design: draft.id, version: '2', tab: 'log' }));
      await applyFixtureStyles(page, css);
      const scroll = page.locator('.rt-scroll');
      const last = page.locator('.rt aside [data-jump]').last();
      await last.click();
      await expect.poll(() => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop), { timeout: 4_000 }).toBeLessThanOrEqual(1);
      await scroll.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      expect(await last.getAttribute('aria-current')).toBe('true');
      await scroll.locator('[data-expand]').last().click();
      expect(await scroll.locator('.rt-reveal').innerText()).toContain('计划 6');
      await scroll.evaluate(el => { el.scrollTop = 0; });
      await expect.poll(() => page.locator('.rt aside [aria-current=true]').getAttribute('data-jump')).toBe('-2');
    }, { viewport: { width: 1280, height: 800 }, reducedMotion });
  }, 20_000);

  it('按完整运行编号查原话，复验须与版本、提交和正式回执一致', async () => {
    const { roundQuotes } = await import('../../web/src/pages/design-workspace/record-model');
    const run = { id: 'RUN-1122', version: 2, commit: second.sourceCommit };
    const fact = { id: 'review', topic: 't', goal: 'g', milestone: 'm', round: run.id, commit: run.commit,
      version: 2, kind: '复验' as const, matched: false, author, at, refs: [run.id], parents: [], lead: '有偏差' };
    const row = { topic: 't', id: 'r', action: '回复', who: '设计', author: author.label, at, title: '', text: fact.lead, version: 2 };
    const mention = { ...row, original: 'f:old', text: '从 RUN-1122 查到 RUN-1123。' };
    const review = { ...row, fact };
    const lines = [review, mention,
      { ...mention, text: 'RUN-11220 aRUN-1122 RUN-1122-b RUN-1122_more' },
      ...[{ version: 1 }, { commit: first.sourceCommit }, { round: 'RUN-1123' }, { refs: ['RUN-1123'] },
        { matched: undefined }].map(change => ({ ...review, text: run.id, fact: { ...fact, ...change } }))];
    expect(roundQuotes(lines, run)).toEqual({ reviews: [review], discussion: [mention] });
    expect(roundQuotes(lines, { ...run, id: 'RUN-1123' })).toEqual({ reviews: [], discussion: [mention] });
  });

  it.each([320, 1280])('记录 %i 宽按同页区域看改动、原话及原附图，保留冲突与旧版', async width => {
    const coedit = { kind: 'coedit' as const, lead: '保留双方的入口', screenId: currentScreen.id, baseVersion: 2,
      region: '返回区', outcome: 'combined' as const, attachmentIds: ['shot-one'],
      sources: [currentComment, currentFeedback].map(row => ({ thread: row.id, at: row.createdAt })) };
    const feedback: DesignFeedback = { ...currentFeedback, replies: [
      { author, at: '2026-11-22T00:00:00Z', body: '两方意见尚有冲突', message: { ...coedit, outcome: 'pending', attachmentIds: [] } },
      { author, at: '2026-11-22T00:05:00Z', body: '最初都用返回，现在保留项目和列表两个去向。', message: coedit },
      { author, at: '2026-11-22T00:01:00Z', body: '已有入口应当保留。', message: { ...coedit, region: '页头', outcome: 'kept', attachmentIds: [] } },
    ], attachments: [{ id: 'shot-one', version: 2, screenId: currentScreen.id, title: '合稿图', author, size: 1000, sha256: 'a'.repeat(64), at }] };
    const draft = { ...historyDraft, feedback: [previousFeedback, feedback] };
    const input = { ...historyWorkspace, designs: [draft] };
    const url = (v: number) => '&design=' + draft.id + '&version=' + v + '&tab=log';
    expect(design(url(1), input)).not.toContain('data-coedits');
    expect(design(url(2), historyWorkspace)).not.toContain('data-coedits');
    const css = await layoutStyles(design(url(2), input), [...draftHeaderStyles, 'web/src/pages/design-workspace/record-timeline.css']);
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl({ design: draft.id, version: '2', tab: 'log' }));
      await applyFixtureStyles(page, css);
      await page.getByRole('button', { name: '同页改动 2 处' }).click();
      const dialog = page.getByRole('dialog', { name: '同页改动' });
      expect(await dialog.locator('h2').allInnerTexts()).toEqual([currentScreen.name + ' · 返回区', currentScreen.name + ' · 页头']);
      const region = dialog.locator('.rt-coedit-group').first();
      expect(await region.innerText()).not.toContain('尚有冲突');
      if (width === 320) {
        const discussion = region.getByRole('button', { name: '打开原讨论' }).first();
        await discussion.evaluate(el => el.scrollIntoView({ block: 'center' }));
        const edges = await discussion.evaluate(el => {
          const r = el.getBoundingClientRect();
          return [-21.5, 21.5].map(dy =>
            el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2 + dy)));
        });
        expect(edges).toEqual([true, true]);
      }
      for (const title of ['原话 1', '原话 2', '查看附图', '此前记录']) {
        await region.locator('summary').filter({ hasText: title }).first().click();
      }
      const text = await region.innerText();
      for (const s of [currentComment.body, currentFeedback.body, '两方意见尚有冲突', '合稿图']) expect(text).toContain(s);
      expect(await region.locator('a.rt-photo').getAttribute('href')).toContain('/artifacts/shot-one');
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      await page.keyboard.press('Escape');
      expect(await dialog.count()).toBe(0);
      expect(commands.filter(c => c.type.startsWith('feedback.'))).toHaveLength(0);
    }, { viewport: { width, height: 812 } });
  }, 30_000);

  it.each([375, 1280])('记录 %i 宽从计划打开同轮图证，关闭后只恢复一次计划入口焦点', async width => {
    const run: DesignRun = { id: 'RUN-plan', version: 2, createdAt: at, commit: second.sourceCommit,
      taskId: 'task-plan', upgradeId: 'upgrade-plan', previewUrl: 'https://example.invalid', cells: [], verdict: 'failed',
      issues: {}, visual: { 'page/phone-light': { imageId: 'actual', referenceImageId: 'design', checks: {}, by: author.id, at } } };
    const draft = { ...historyDraft, frozen: 2, runs: [run], versions: [first, { ...second, acceptanceMode: 'objective' as const,
      screens: [historyScreen('page', '核对计划')] }], recordSnapshot: {
      projectId, designId: historyDraft.id, version: run.version, upgradeId: run.upgradeId, runId: run.id, taskId: run.taskId,
      commit: run.commit, pairs: ['page/phone-light'], imageId: 'actual', referenceImageId: 'design',
    } };
    const input = { ...historyWorkspace, designs: [draft], permissions: { ...workspace.permissions, write: false } };
    const css = await layoutStyles(design(`&design=${draft.id}&version=2&tab=log`, input),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/record-timeline.css']);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl({ design: draft.id, version: '2', tab: 'log' }));
      await applyFixtureStyles(page, css);
      const enter = page.locator('[data-accept-link]');
      const proof = page.getByRole('dialog', { name: '同轮图证' });
      await page.locator('[data-next]').click();
      await enter.click();
      await page.locator('[data-back-plan]').click();
      expect(await enter.evaluate(el => el === document.activeElement)).toBe(true);
      for (const exit of ['关闭', 'Escape', '返回后续计划', ...(width === 375 ? ['下拉'] : [])]) {
        await enter.click();
        await page.locator('[data-snapshot-proof]').click();
        await proof.waitFor();
        if (exit === '关闭') {
          if (width === 375) {
            const title = proof.locator('header > b');
            const titlePixels = () => title.screenshot({ animations: 'disabled' });
            const initial = await titlePixels();
            const header = proof.locator('header');
            const sheet = await header.evaluate(el => {
              const rect = el.closest('dialog')!.getBoundingClientRect();
              const handle = getComputedStyle(el, '::before');
              return [rect.width, rect.bottom, el.getBoundingClientRect().height, handle.width, handle.height];
            });
            expect(sheet).toEqual([375, 812, 48, '36px', '4px']);
            await header.evaluate(el => { el.style.willChange = 'transform'; });
            try {
              expect((await titlePixels()).equals(initial), '手机图证标题独立合成后字形位置应一致').toBe(true);
            } finally {
              await header.evaluate(el => { el.style.removeProperty('will-change'); });
            }
          }
          // 原型把规划样式打进同一文件，正式站则可能在设计样式之后才加载它。
          const appearance = () => page.evaluate(() => ({
            title: getComputedStyle(document.querySelector('.dw-draft-heading h1')!).letterSpacing,
            radius: getComputedStyle(document.querySelector('dialog[open] select')!).borderRadius,
          }));
          const before = await appearance();
          await applyFixtureStyles(page, await readFile('web/src/pages/engineering-planning/planning.css', 'utf8'));
          const after = await appearance();
          if (width === 375) expect(after.title).toBe(before.title);
          expect(after.radius).toBe(before.radius);
        }
        if (exit === 'Escape') await page.keyboard.press('Escape');
        else if (exit === '下拉') {
          const header = proof.locator('header');
          const point = (await header.boundingBox())!;
          const drag = async (distance: number) => {
            await page.mouse.move(point.x + point.width / 2, point.y + 6);
            await page.mouse.down();
            await page.mouse.move(point.x + point.width / 2, point.y + 6 + distance, { steps: 5 });
            await page.mouse.up();
          };
          await drag(30);
          expect((await header.boundingBox())?.y).toBe(point.y);
          await drag(90);
        } else await proof.getByRole('button', { name: exit, exact: true }).click();
        await proof.waitFor({ state: 'hidden' });
        await expect.poll(() => new URL(page.url()).searchParams.get('recordProof'), { timeout: 1500 }).toBeNull();
        expect(await enter.evaluate(el => el === document.activeElement), exit).toBe(true);
        expect(await page.locator('.rt-scroll').evaluate(el => el.scrollTop)).toBeLessThanOrEqual(1);
      }
      await page.reload();
      await applyFixtureStyles(page, css);
      await enter.waitFor();
      expect(await proof.count()).toBe(0);
      expect(new URL(page.url()).searchParams.get('version')).toBe('2');
      expect(await enter.evaluate(el => el === document.activeElement)).toBe(true);
      await page.locator('[data-future]').click();
      const search = page.locator('[data-search]');
      await search.click();
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      expect(await search.evaluate(el => el === document.activeElement)).toBe(true);
    }, { viewport: { width, height: 812 }, reducedMotion: 'reduce' });
  }, 30_000);

  it.each([375, 1280])('记录 %i 宽从图证和判定依据查原话，保留原轮次与选中的画面', async width => {
    const run: DesignRun = { id: 'RUN-101', version: 2, createdAt: at, commit: first.sourceCommit,
      previewUrl: 'https://example.invalid', cells: [], verdict: 'failed', issues: {} };
    const latest: DesignRun = { ...run, id: 'RUN-102', commit: second.sourceCommit, visual: {
      'page/desktop-light': { imageId: 'desk', checks: {}, by: author.id, at },
      'page/phone-light': { imageId: 'phone', checks: {}, by: author.id, at },
      'short/phone-light': { imageId: 'short', checks: {}, by: author.id, at },
    } };
    const review = { id: 'review', topic: 't', goal: 'g', milestone: 'm', round: run.id, version: 2,
      kind: '复验' as const, author, at, matched: false, refs: [run.id], parents: [], commit: run.commit, lead: '首次复验不符' };
    const reporter = { id: 'tester', label: '实现智能体', kind: 'impl-agent' as const };
    const feedback = [{ ...currentFeedback, replies: ['上一轮 RUN-101', '返回失去筛选，见 RUN-102。', '下一步保留筛选', '补充 RUN-102'].map(
      (body, i) => ({ author: reporter, body, at: '2026-11-21T00:0' + i + ':00.000Z' })) }];
    const longName = '长标题保留主题'.repeat(12);
    const draft = { ...historyDraft, versions: historyDraft.versions.map(v => ({ ...v,
      screens: [...v.screens, historyScreen('page', longName), historyScreen('short', '原话')] })), runs: [run, latest], feedback, recordTopics: [
      { start: review, latest: review, review, facts: [review], count: 1, next: [] },
    ] };
    const input = { ...historyWorkspace, designs: [draft] };
    const css = await layoutStyles(design(`&design=${draft.id}&version=2&tab=log`, input),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/record-timeline.css']);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl({ design: draft.id, version: '2', tab: 'log' }));
      await applyFixtureStyles(page, css);
      const dialog = page.getByRole('dialog');
      const button = (name: string) => dialog.getByRole('button', { name, exact: true });
      await page.locator('[data-proof]').click();
      await dialog.locator('select').selectOption('page/phone-light');
      expect(await button('查看复验原话').count()).toBe(0);
      await button('查看讨论原话').click();
      expect(await dialog.locator('.rt-body > .rt-text').innerText()).toContain('补充 RUN-102');
      await dialog.getByLabel('选择原话').selectOption({ index: 1 });
      expect(await dialog.locator('.rt-body > .rt-text').innerText()).toContain('返回失去筛选');
      expect(await dialog.locator('.rt-role').innerText()).toBe('实现智能体');
      expect(await dialog.innerText()).not.toContain('首次复验不符');
      const context = dialog.getByText('看前后文', { exact: true });
      if (width === 375) {
        await context.evaluate(el => el.scrollIntoView({ block: 'center' }));
        const center = await context.evaluate(el => {
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
        await page.mouse.click(center.x, center.y + 21);
        expect(await context.evaluate(el => el.closest('details')?.open)).toBe(true);
      } else await context.click();
      expect(await dialog.innerText()).toContain('其他轮次');
      expect(await dialog.innerText()).toContain('下一步保留筛选');
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      await button('返回同轮图证').click();
      expect(await dialog.locator('select').inputValue()).toBe('page/phone-light');
      await dialog.locator('p').filter({ hasText: longName }).waitFor({ state: 'visible' });
      expect(await dialog.locator('select option:checked').innerText()).toMatch(/^手机浅色/);
      expect(await dialog.locator('p').filter({ hasText: longName }).isVisible()).toBe(true);
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      expect(await button('查看讨论原话').evaluate(el => el === document.activeElement)).toBe(true);
      await dialog.locator('select').evaluate(el => {
        // 模拟全局自绘箭头，只给当前文字多留半个字，防止重复扣除箭头宽度。
        const style = getComputedStyle(el);
        const ctx = document.createElement('canvas').getContext('2d')!;
        ctx.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
        Object.assign(el.style, { appearance: 'none', paddingRight: '2em', boxSizing: 'content-box',
          width: Math.ceil(ctx.measureText('原话 · 手机浅色').width + parseFloat(style.fontSize) / 2) + 'px' });
      });
      await dialog.locator('select').selectOption('short/phone-light');
      expect(await dialog.locator('select option:checked').innerText()).toBe('原话 · 手机浅色');
      expect(await dialog.locator('p[aria-live]').count()).toBe(0);
      await button('查看其他轮次').click();
      await dialog.locator('.rt-run').filter({ hasText: run.id }).click();
      await button('查看复验原话').click();
      expect(await dialog.innerText()).toContain('历史验收');
      expect(await dialog.innerText()).toContain('首次复验不符');
      await button('返回判定依据').click();
      expect(await button('查看复验原话').evaluate(el => el === document.activeElement)).toBe(true);
      expect(await dialog.innerText()).toContain(run.id);
      expect(await dialog.innerText()).not.toContain(latest.id);
    }, { viewport: { width, height: 812 } });
  }, 30_000);

  it('只有被引用的反馈或评论能追溯验收项，区分单项和签收并回到原轮图证', async () => {
    const run: DesignRun = { id: 'RUN-cited', version: 1, createdAt: at, commit: first.sourceCommit,
      previewUrl: 'https://example.invalid', cells: [], verdict: 'passed', issues: {},
      visual: { 'page/desktop-light': { imageId: 'desktop', checks: {}, by: author.id, at },
        'page/phone-light': { imageId: 'phone', checks: {}, by: author.id, at } } };
    const trace = { owner: '负责人', result: '待签收', next: '核对本轮结论', runId: run.id, commit: run.commit,
      items: [{ id: 'A-03', rule: '保留选中项', result: '通过', slots: [
        { slot: 'phone-light', status: '通过', actual: '仍选中原项目', imageId: 'phone' },
      ] }] };
    const recordTopics = [currentFeedback.id, currentComment.id].map((thread, i) => {
      const start = { id: 'proposal-' + i, topic: 'topic-' + i, kind: '提议' as const, version: 1, round: 'upgrade',
        author, goal: 'g', milestone: 'm', parents: [], refs: [], lead: '补充验收条件', at, source: { thread, at }, trace };
      return { start, latest: start, facts: [start], count: 1, next: [] };
    });
    const reply = { author, at: '2026-11-21T00:00:00.000Z', body: '未单独关联的回复' };
    const draft = { ...historyDraft, recordTopics, comments: [{ ...currentComment, version: 1 }],
      feedback: [{ ...currentFeedback, version: 1, replies: [reply] }],
      runs: [run, { ...run, id: 'RUN-newer', visual: undefined }] };
    await withDesignBrowser(() => ({ ...historyWorkspace, designs: [draft] }), async page => {
      await page.goto(browserDesignUrl({ design: draft.id, version: '2', tab: 'log' }));
      await page.locator('[data-search]').click();
      const rows = page.locator('dialog .rt-row');
      expect(await rows.filter({ hasText: reply.body }).locator('.rt-trace').count()).toBe(0);
      for (const body of [currentComment.body, currentFeedback.body]) {
        expect(await rows.filter({ hasText: body }).innerText()).toContain('验收项 A-03 · 负责人跟进 · 待签收');
      }
      await rows.filter({ hasText: currentFeedback.body }).click();
      const detail = page.locator('dialog .rt-trace-detail');
      expect(await detail.innerText()).toContain('A-03 · 通过');
      expect(await detail.innerText()).toContain('整轮未签收');
      await detail.getByText('查看图证', { exact: true }).click();
      const proof = page.getByRole('dialog', { name: '同轮图证' });
      expect(await proof.innerText()).toContain(run.id);
      expect(await proof.locator('select').inputValue()).toBe('page/phone-light');
      await proof.getByText('返回原话').click();
      expect(await page.locator('dialog').innerText()).toContain(currentFeedback.body);
    });
  }, 20_000);

  it('从新版记录查旧版的举证时，加载原版并按原运行打开图证', async () => {
    const proof = { id: 'rec-proof', topic: 'original', parents: [], version: 1, goal: 'g', milestone: 'm',
      round: 'historical-run', kind: '举证' as const, at, lead: '原版验收实拍', refs: ['photo'], author };
    const original: DesignRun = { id: proof.round, version: 1, createdAt: at, commit: first.sourceCommit,
      previewUrl: 'https://example.invalid', cells: [], verdict: 'needs_evidence', issues: {} };
    const other = { ...original, id: 'newer-run' };
    const input = { ...historyWorkspace, designs: [{ ...historyDraft, runs: [original, other],
      recordTopics: [{ start: proof, latest: proof, facts: [proof], count: 1, next: [] }] }] };
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl({ design: historyDraft.id, version: '2', tab: 'log' }));
      await page.locator('[data-search]').click();
      await page.locator('dialog .rt-row').filter({ hasText: proof.lead }).click();
      await page.getByText('查看同轮图证').click();
      await page.getByRole('dialog', { name: '同轮图证' }).waitFor();
      expect(new URL(page.url()).searchParams.get('version')).toBe('1');
      expect(await page.locator('dialog').innerText()).toContain(original.id);
      expect(await page.locator('dialog').innerText()).not.toContain(other.id);
    });
  }, 20_000);

  it.each([375, 1280])('记录页 %i 宽可定位现在、展开、搜索并区分同一原话的两条后续', async width => {
    const records = ['原提议', '第一项调整', '第二项调整'].map((lead, i) => {
      const start = { id: 'rec-' + i, topic: 'event-' + i, parents: i ? ['event-0'] : [], version: 2,
        goal: 'g', milestone: 'm', round: 'run', kind: '提议' as const, at, lead, refs: [], author,
        source: { thread: currentFeedback.id, at } };
      return { start, latest: start, facts: [start], count: 1, next: i ? [] : ['event-1', 'event-2'] };
    });
    const draft = { ...historyDraft, recordTopics: records };
    const input = { ...historyWorkspace, designs: [draft] };
    const css = await layoutStyles(design(`&design=${draft.id}&version=2&tab=log`, input),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/record-timeline.css']);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl({ design: draft.id, version: '2', tab: 'log' }));
      await applyFixtureStyles(page, css);
      const scroll = page.locator('.rt-scroll');
      await scroll.waitFor();
      if (width === 375) await page.getByRole('button', { name: '更多记录工具' }).click();
      await page.locator('[data-home]').click();
      await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(50);
      expect(await scroll.evaluate(el => el.clientWidth >= el.scrollWidth)).toBe(true);
      expect(await scroll.innerText()).not.toContain(currentComment.body);
      if (width === 375) {
        await page.getByRole('button', { name: '更多记录工具' }).click();
        await page.getByRole('button', { name: '时间导航' }).click();
        const map = page.getByRole('dialog', { name: '时间导航' });
        expect(await map.getByText('时间导航', { exact: true }).count()).toBe(1);
        expect(await map.locator('nav small').first().evaluate(el => getComputedStyle(el).whiteSpace)).toBe('nowrap');
        await map.getByRole('button', { name: '关闭' }).click();
      }
      await page.locator('[data-next]').click();
      await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeLessThan(50);
      if (width === 375) await page.getByRole('button', { name: '更多记录工具' }).click();
      await page.locator('[data-home]').click();
      await page.locator('[data-graph]').click();
      const branches = page.locator('.rt-lanes[data-causal-branch] button');
      expect(await branches.count()).toBe(2);
      expect(await branches.first().evaluate(button => (button.closest('.rt-excerpt') ?? button).textContent)).toContain('第一项调整');
      await branches.last().click();
      expect(await page.locator('dialog h3').first().innerText()).toBe('第二项调整');
      expect(await page.locator('dialog').innerText()).toContain(currentFeedback.body);
      await page.getByText('定位到该事件').click();
      expect(await scroll.locator('.rt-reveal').innerText()).toContain('第二项调整');
      await page.locator('[data-all]').click();
      expect(await scroll.innerText()).toContain(currentComment.body);
      const entry = scroll.locator('article').filter({ hasText: currentComment.body }).first();
      await entry.locator('button[data-row][data-index]').click();
      expect(await page.getByRole('dialog', { name: '记录原文' }).innerText()).toContain(currentComment.body);
      await page.getByRole('button', { name: '关闭' }).click();
      await page.locator('[data-key]').click();
      await page.locator('[data-search]').click();
      await page.getByRole('searchbox').fill(currentComment.body);
      expect(await page.locator('dialog .rt-row').count()).toBe(1);
    }, { viewport: { width, height: 800 }, reducedMotion: 'reduce' });
  }, 20_000);

  it('A-10/A-51/A-63 从旧地址进入记录、查看实际反馈，并保留交付的三个入口', async () => {
    const css = await layoutStyles(design(`&design=${guidedDraft.id}&version=18&tab=log&log=versions`, guidedWorkspace), draftHeaderStyles);
    await withDesignBrowser(() => guidedWorkspace, async page => {
      const document = { design: guidedDraft.id, version: '18' };
      await page.goto(browserDesignUrl({ ...document, tab: 'delivery', full: 'delivery', part: 'feedback' }));
      await applyFixtureStyles(page, css);
      await page.locator('.dr-views').getByRole('tab', { name: '反馈和资料', exact: true }).waitFor({ timeout: 3_000 });
      expect(await page.locator('.dw-full').count()).toBe(0);
      await page.locator('.dr-views').getByRole('tab', { name: '按版本', exact: true }).click();
      await page.locator('.dr-top').getByRole('searchbox', { name: '搜索记录' }).waitFor();
      await page.locator('.dr-card-h').getByRole('navigation', { name: '切换版本' }).waitFor();
      const measured = await page.locator('.dr').evaluate(root => {
        const box = (selector: string) => root.querySelector(selector)!.getBoundingClientRect();
        const views = box('.dr-views'), search = box('.dr-search'), card = box('.dr-card-h');
        const main = box('.dr-main'), rail = box('.dr-rail');
        return { toolbarRowDelta: Math.abs(views.y + views.height / 2 - search.y - search.height / 2),
          rowGap: card.y - views.bottom, arrowGap: box('.dr-vbar ol').x - box('.dr-vstep').right,
          topDelta: Math.abs(main.top - rail.top), bottomDelta: Math.abs(main.bottom - rail.bottom) };
      });
      expect(measured.toolbarRowDelta).toBeLessThanOrEqual(2);
      expect(measured.rowGap).toBeGreaterThan(0);
      expect(measured.arrowGap).toBeLessThanOrEqual(4);
      expect(measured.topDelta).toBeLessThanOrEqual(1);
      expect(measured.bottomDelta).toBeLessThanOrEqual(1);
      await page.goto(browserDesignUrl({ ...document, tab: 'delivery', pane: 'deliver' }));
      await page.getByRole('tab', { name: '要点', exact: true }).waitFor({ timeout: 3_000 });
      expect(await page.getByRole('tab', { name: '要点', exact: true }).getAttribute('aria-selected')).toBe('true');
      await page.getByRole('tab', { name: '画面', exact: true }).waitFor();
      await page.getByRole('tab', { name: '评论', exact: true }).waitFor();
      await page.getByRole('heading', { name: /^这一屏要做到/ }).waitFor();
    }, { viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  }, 15_000);

  it('同一份稿件的新版展示新右栏，历史版沿用原画面入口', async () => {
    await withDesignBrowser(() => guidedWorkspace, async page => {
      await page.goto(browserDesignUrl({ design: guidedDraft.id, version: '18' }));
      const side = page.getByRole('complementary', { name: '画面、要点和评论' });
      await side.getByRole('heading', { name: '演示流程' }).waitFor();
      await side.getByRole('tab', { name: '评论' }).click();
      await side.getByRole('button', { name: '在画面上评论' }).waitFor();
      await side.getByRole('tab', { name: '要点' }).click();
      for (const item of ['这一版解决什么', '这一屏要做到']) {
        await side.getByRole('heading', { name: new RegExp(item) }).waitFor();
      }
      await page.getByRole('combobox', { name: '稿件版本' }).selectOption('2');
      await side.waitFor({ state: 'hidden' });
      await page.getByRole('complementary', { name: '这一屏的需求、说明、反馈和资料' })
        .getByText(currentScreen.name, { exact: true }).waitFor();
    });
  }, 20_000);

  it('画廊和演示区通过可见入口打开缺图与读图失败的原型', async () => {
    const available = historyScreen('gallery-available', '设计库概览');
    const missing = historyScreen('gallery-missing', '设计库列表');
    const broken = historyScreen('gallery-broken', '连接设置');
    const version: DesignVersion = {
      ...guidedVersion,
      version: 24,
      title: '交付画廊缩略图检查',
      screens: [available, missing, broken].map(screen => ({ ...screen, themes: ['light' as const] })),
      demo: [available, missing, broken].map(screen => ({ screen: screen.id, title: screen.name })),
      renders: {
        [available.id]: { light: { id: 'fixture-thumbnail-available', sha256: 'a'.repeat(64) } },
        [broken.id]: { light: { id: 'fixture-thumbnail-broken', sha256: 'b'.repeat(64) } },
      },
    };
    const draft = { ...guidedDraft, id: 'DSN-fixture-gallery', versions: [version], comments: [], feedback: [] };
    await withDesignBrowser(() => ({ ...guidedWorkspace, designs: [draft] }), async (page, commands) => {
      const thumbnailReads: URLSearchParams[] = [];
      await page.route(url => url.pathname === `/api/projects/${projectId}/design` && url.searchParams.get('view') === 'thumbnails', route => {
        thumbnailReads.push(new URL(route.request().url()).searchParams);
        return route.fulfill({ json: { designId: draft.id, version: version.version, state: 'unavailable',
          total: 3, completed: 2, renders: version.renders } });
      });
      await page.route('**/design/artifacts/fixture-thumbnail-available', route =>
        route.fulfill({ contentType: 'image/png', body: thumbnailPng }));
      await page.route(url => url.pathname.endsWith('/design/artifacts/fixture-thumbnail-broken'), route => route.fulfill({ status: 404 }));
      await page.route(url => url.pathname.endsWith('/design/artifacts/' + version.prototypeId), route => route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: decorateDesignPrototype(`<!doctype html><html><head><title>演示原型</title></head><body>
          <h1></h1><script>document.querySelector('h1').textContent = '原型 ' + location.hash.slice(2);</script>
          </body></html>`),
      }));

      await page.goto(browserDesignUrl());
      await page.getByRole('link', { name: version.title, exact: true }).first().click();
      const all = page.getByRole('button', { name: '全部 3 屏', exact: true });
      await all.click();
      const gallery = page.locator('.dw-all-screens');
      const card = (screen: DesignScreen) => gallery.getByRole('button', { name: '打开原型 ' + screen.name, exact: true });
      const frame = page.locator('.dw-single .dw-frame');
      await gallery.waitFor();
      expect(await gallery.locator('iframe').count()).toBe(0);
      expect(await card(missing).innerText()).toContain('缺少缩略图');
      await card(missing).getByText('打开原型', { exact: true }).waitFor();
      await card(broken).getByText('缩略图加载失败', { exact: true }).waitFor();
      await card(broken).getByText('打开原型', { exact: true }).waitFor();
      await expect.poll(() => card(available).locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
      await expect.poll(() => thumbnailReads.some(params => params.get('designId') === draft.id && params.get('version') === '24')).toBe(true);
      await page.getByText(/自动.*缩略图.*(?:暂不可用|未启用|尚未配置)|(?:暂不可用|未启用|尚未配置).*自动.*缩略图/).first().waitFor();
      expect(await page.getByRole('button', { name: '生成缩略图', exact: true }).count()).toBe(0);
      expect(commands).toHaveLength(0);
      const inspect = async (screen: DesignScreen) => {
        await frame.waitFor();
        expect(await frame.getAttribute('data-screen')).toBe(screen.id);
        expect(new URL(page.url()).searchParams.get('screen')).toBe(screen.id);
        const prototype = frame.locator('iframe');
        expect(await prototype.getAttribute('sandbox')).toBe('allow-scripts');
        expect(new URL((await prototype.getAttribute('src'))!, page.url()).hash).toBe(screen.route);
        await expect.poll(() => frame.getAttribute('data-preview-state'), { timeout: 6000 }).toBe('ready');
        await prototype.contentFrame().getByRole('heading', { name: '原型 ' + screen.id, exact: true }).waitFor();
      };
      await card(missing).focus();
      await page.keyboard.press('Enter');
      await inspect(missing);

      const side = page.getByRole('complementary', { name: '画面、要点和评论' });
      const missingStep = side.locator(`button[data-screen="${missing.id}"]`);
      await missingStep.getByText('打开原型', { exact: true }).waitFor();

      await all.click();
      await card(broken).click();
      await inspect(broken);

      await all.click();
      await card(available).click();
      await inspect(available);
    });
  }, 20_000);

  it('画廊打开时点击演示侧栏的当前画面或其他画面都返回单屏', async () => {
    await withDesignBrowser(() => guidedWorkspace, async page => {
      await page.goto(browserDesignUrl());
      await page.getByRole('link', { name: guidedVersion.title, exact: true }).first().click();
      const side = page.getByRole('complementary', { name: '画面、要点和评论' });
      const gallery = page.locator('.dw-all-screens');
      const all = page.getByRole('button', { name: '全部 3 屏', exact: true });
      const selected = page.getByRole('combobox', { name: '选择画面' });
      await expect.poll(() => selected.inputValue()).toBe(currentScreen.id);
      await all.click();
      await gallery.waitFor();
      await side.locator(`button[data-screen="${currentScreen.id}"]`).click();
      await expect.poll(() => gallery.isVisible()).toBe(false);
      expect(await selected.inputValue()).toBe(currentScreen.id);

      const next = guidedVersion.screens[1];
      await all.click();
      await gallery.waitFor();
      await side.locator(`button[data-screen="${next.id}"]`).click();
      await expect.poll(() => gallery.isVisible()).toBe(false);
      await expect.poll(() => selected.inputValue()).toBe(next.id);
      expect(new URL(page.url()).searchParams.get('screen')).toBe(next.id);
    });
  }, 15_000);

  it('所选版本补图后显示进度，部分完成时可重试并取回剩余图片', async () => {
    const firstScreen = historyScreen('recovery-overview', '补图概览');
    const nextScreen = historyScreen('recovery-details', '补图详情');
    const version: DesignVersion = {
      ...guidedVersion, version: 24, title: '同一版本补图检查',
      screens: [firstScreen, nextScreen].map(screen => ({ ...screen, themes: ['light' as const] })),
    };
    const draft = { ...guidedDraft, id: 'DSN-fixture-recovery', versions: [version], comments: [], feedback: [] };
    const renders: DesignThumbnailStatus['renders'] = {};
    let state: DesignThumbnailStatus['state'] = 'idle';
    await withDesignBrowser(() => ({ ...guidedWorkspace, designs: [{ ...draft, versions: [{ ...version, renders }] }] }), async (page, commands) => {
      const path = `/api/projects/${projectId}/design`;
      await page.route(url => url.pathname === path && url.searchParams.get('view') === 'thumbnails', route =>
        route.fulfill({
          json: { designId: draft.id, version: version.version, state,
            total: 2, completed: Object.keys(renders).length, renders } satisfies DesignThumbnailStatus,
        }));
      await page.route(url => url.pathname === path + '/commands', async route => {
        commands.push(route.request().postDataJSON());
        state = 'running';
        return route.fulfill({ json: { projectId, result: { designId: draft.id, version: version.version } } });
      });
      await page.route('**/design/artifacts/fixture-generated-*', route =>
        route.fulfill({ contentType: 'image/png', body: thumbnailPng }));

      await page.goto(browserDesignUrl());
      await page.getByRole('link', { name: version.title, exact: true }).first().click();
      await page.getByRole('button', { name: '全部 2 屏', exact: true }).click();
      const gallery = page.locator('.dw-all-screens');
      const card = (screen: DesignScreen) => gallery.getByRole('button', { name: '打开原型 ' + screen.name, exact: true });
      const progress = page.getByText(/正在生成|生成中/).first();
      await page.getByRole('button', { name: '生成缩略图', exact: true }).click();
      await progress.waitFor();
      expect(commands).toHaveLength(1);
      const expected = { type: 'reference.generate', designId: draft.id, version: version.version };
      expect(commands[0]).toMatchObject(expected);
      renders[firstScreen.id] = { light: { id: 'fixture-generated-overview', sha256: 'a'.repeat(64) } };
      state = 'incomplete';
      const retry = page.getByRole('button', { name: /重试.*(?:生成|缩略图)/ });
      await retry.waitFor();
      await expect.poll(() => card(firstScreen).locator('img').count()).toBe(1);
      await card(nextScreen).getByText('缺少缩略图', { exact: true }).waitFor();

      await retry.click();
      await progress.waitFor();
      expect(commands).toHaveLength(2);
      expect(commands[1]).toMatchObject(expected);
      renders[nextScreen.id] = { light: { id: 'fixture-generated-details', sha256: 'b'.repeat(64) } };
      state = 'ready';
      await expect.poll(() => gallery.locator('img').count(), { timeout: 6000 }).toBe(2);
      expect(await gallery.locator('iframe').count()).toBe(0);
      expect(await retry.isVisible()).toBe(false);
      await progress.waitFor({ state: 'hidden' });
    });
  }, 30_000);

  it('手机文件夹长名称最多显示两行，数量独立显示且不列出空画板', async () => {
    const group = 'CDS 控制台 · 框架实战验证';
    const markup = design('&kind=design&view=folders', { ...workspace, designs: [
      { ...bound, versions: [{ ...first, group }] },
      { ...unbound, versions: [{ ...first, group: '研发工作区' }] },
    ] });
    await withLayout(markup, draftHeaderStyles, async page => {
      await page.setViewportSize({ width: 390, height: 844 });
      const folder = page.locator('.dw-folder').filter({ hasText: group });
      expect(await folder.locator('.dw-folder-meta').innerText()).toContain('1 份设计稿');
      expect(await folder.innerText()).not.toContain('0 张画板');
      expect(await folder.locator('.dw-folder-title small').innerText()).toBe('1 项');
      const lines = () => folder.locator('strong').evaluate(el =>
        Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
      expect(await lines()).toBe(2);
      expect(await folder.locator('strong').evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      await page.setViewportSize({ width: 1280, height: 800 });
      expect(await folder.locator('strong').evaluate(el => getComputedStyle(el).whiteSpace)).toBe('nowrap');
    });
  });

  it('画板和无图稿件按可见区域绘制，离屏仍保留标题、打开链接及尺寸', async () => {
    const frames = Array.from({ length: 4 }, (_, i) => ({
      id: 'frame-' + i, code: 'A-' + i, title: '屏幕 ' + i, file: 'screen-' + i + '.html',
      x: 900 * i, y: 0, width: 800, height: 600,
    }));
    const library: DesignWorkspace = {
      ...workspace,
      designs: Array.from({ length: 19 }, (_, i) => ({
        id: 'DSN-art-' + i, projectId, comments: [], runs: [],
        versions: [{ ...first, title: '无图稿件 ' + i, screens: [currentScreen], renders: undefined,
          createdAt: new Date(Date.parse(at) - i * 2000).toISOString() }],
      })),
      boards: Array.from({ length: 19 }, (_, i) => ({
        id: 'BRD-art-' + i, projectId, title: '设计画板 ' + i, author, visibility: 'team',
        defaultLayout: 'row', deviceHint: '', frames, createdAt: at,
        updatedAt: new Date(Date.parse(at) - i * 2000 - 1000).toISOString(),
      })),
    };
    const css = await layoutStyles(design('', library), [...draftHeaderStyles, 'web/src/pages/design-workspace/design-board.css']);
    for (const [width, observer] of [[1280, true], [390, true], [850, false]] as const) {
      await withDesignBrowser(() => library, async (page, commands) => {
        await page.route(url => url.pathname === '/design', route => route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html data-theme="light"><head><meta charset="UTF-8"><style>' + css + '</style></head>' +
          '<body><div id="root"></div><script src="/fixture-design.js"></script></body></html>',
        }));
        if (!observer) await page.addInitScript(() => Object.defineProperty(window, 'IntersectionObserver', { value: undefined }));
        await page.goto(browserDesignUrl());
        const art = page.locator('.dw-thumb :is(.db-stack-stage, svg.db-doc-svg-thumb)');
        await art.first().waitFor();
        expect(await art.count()).toBe(38);
        const firstArt = art.first(), lastArt = art.last();
        const innerArtwork = (node: typeof firstArt) => node.locator('rect, .db-paper-deck');
        await expect.poll(() => innerArtwork(firstArt).count()).toBeGreaterThan(0);
        const firstKind = await firstArt.getAttribute('class');
        const lastKind = await lastArt.getAttribute('class');
        expect(firstKind).not.toBe(lastKind);
        const lastCard = page.locator('.dw-design-card').filter({ has: page.locator('.' + lastKind!.split(/\s+/)[0]) }).last();
        const href = await lastCard.locator('.dw-card-cover').getAttribute('href');
        expect(href).toBeTruthy();
        expect(await lastCard.locator('.dw-card-title').textContent()).toBeTruthy();
        const size = () => lastArt.evaluate(el => [el.clientWidth, el.clientHeight]);
        const before = await size();
        expect(Math.min(...before)).toBeGreaterThan(0);
        if (observer) expect(await lastArt.locator('*').count()).toBe(0);
        else expect(await innerArtwork(lastArt).count()).toBeGreaterThan(0);
        await lastArt.scrollIntoViewIfNeeded();
        const mounted = innerArtwork(lastArt).first();
        await mounted.waitFor({ state: 'attached' });
        expect(await size()).toEqual(before);
        expect(await lastCard.locator('.dw-card-cover').getAttribute('href')).toBe(href);
        if (lastKind?.includes('db-doc-svg-thumb')) {
          const fill = await mounted.getAttribute('fill');
          await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
          await expect.poll(() => mounted.getAttribute('fill')).not.toBe(fill);
        } else {
          const editorial = lastArt.locator('.db-editorial-face');
          await editorial.waitFor({ state: 'attached' });
          const beforeFaceTheme = await editorial.getAttribute('data-face-theme');
          const beforeStageBg = await lastArt.evaluate(el => getComputedStyle(el).backgroundColor);
          await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
          await expect.poll(() => editorial.getAttribute('data-face-theme')).not.toBe(beforeFaceTheme);
          await expect.poll(() => lastArt.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(beforeStageBg);
        }
        await firstArt.scrollIntoViewIfNeeded();
        expect(await innerArtwork(firstArt).count()).toBeGreaterThan(0);
        expect(await innerArtwork(lastArt).count()).toBeGreaterThan(0);
        expect(commands).toHaveLength(0);
      }, { viewport: { width, height: 600 } });
    }
  }, 45_000);

  it('稿件封面只加载到邻近区域，跳到末尾能看到正确图片，往返与缺少观察器都可用', async () => {
    const drafts: DesignEntry[] = Array.from({ length: 24 }, (_, i) => ({
      id: 'DSN-cover-' + i, projectId, comments: [], runs: [], versions: [{
        ...first, title: '稿件 ' + i, screens: [currentScreen],
        cover: { id: 'cover-light-' + i, sha256: 'd'.repeat(64), screenId: currentScreen.id, theme: 'light' },
        coverDark: { id: 'cover-dark-' + i, sha256: 'c'.repeat(64), screenId: currentScreen.id, theme: 'dark' },
      }],
    }));
    const library = { ...workspace, designs: drafts };
    const css = await layoutStyles(design('', library), draftStyles);
    for (const [width, observer] of [[1280, true], [390, true], [850, false]] as const) {
      await withDesignBrowser(() => library, async (page, commands) => {
        const reads: string[] = [];
        await page.route(url => url.pathname === '/design', route => route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html data-theme="light"><head><meta charset="UTF-8"><style>' + css + '</style></head>' +
          '<body><div id="root"></div><script src="/fixture-design.js"></script></body></html>',
        }));
        if (!observer) await page.addInitScript(() => Object.defineProperty(window, 'IntersectionObserver', { value: undefined }));
        await page.route(url => url.pathname.includes('/design/artifacts/'), route => {
          reads.push(new URL(route.request().url()).pathname.split('/').pop()!);
          return route.fulfill({ contentType: 'image/png', body: thumbnailPng });
        });
        await page.goto(browserDesignUrl());
        const cards = page.locator('[data-testid^="design-card-DSN-cover-"]');
        await cards.first().waitFor();
        const images = cards.locator('.dw-thumb img');
        await expect.poll(() => images.count()).toBe(drafts.length);
        const firstImage = images.first(), lastImage = images.last();
        const ready = (img: typeof firstImage) => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0);
        await firstImage.scrollIntoViewIfNeeded();
        // 首图可能在滚动前已预取。滚动后新进入视口的卡片要等下一批观察器通知。
        // 在原有等待窗口内检查首图和所有可见封面，布局变化也不能漏掉已见过的卡片。
        const required = new Set<string>();
        await expect.poll(async () => {
          const covers = await images.evaluateAll(rows => rows.map(node => {
            const img = node as HTMLImageElement;
            const frame = img.closest('.cds-main')!.getBoundingClientRect();
            const bounds = img.getBoundingClientRect();
            return {
              id: img.closest('[data-testid^="design-card-DSN-cover-"]')!.getAttribute('data-testid')!.split('-').pop()!,
              visible: bounds.top < frame.bottom && bounds.bottom > frame.top,
              src: img.getAttribute('src'),
              loaded: img.complete && img.naturalWidth > 0,
            };
          }));
          for (const cover of covers) if (cover.visible) required.add(cover.id);
          return {
            count: covers.length,
            visible: covers.some(cover => cover.visible),
            pending: covers.filter((cover, index) => (index === 0 || required.has(cover.id))
              && (!cover.loaded || !cover.src?.endsWith('/cover-light-' + cover.id))),
          };
        }, { message: `${width}px 可见稿件应各自加载对应的浅色封面` }).toEqual({ count: drafts.length, visible: true, pending: [] });
        const lastId = (await cards.last().getAttribute('data-testid'))!.split('-').pop();
        const expected = 'cover-light-' + lastId;
        if (observer) {
          expect(await lastImage.getAttribute('src')).toBeNull();
          expect(reads).not.toContain(expected);
        } else {
          expect(await lastImage.getAttribute('src')).toContain(expected);
        }
        await lastImage.scrollIntoViewIfNeeded();
        await expect.poll(() => ready(lastImage)).toBe(true);
        expect(await lastImage.getAttribute('src')).toContain('/' + expected);
        await firstImage.scrollIntoViewIfNeeded();
        await lastImage.scrollIntoViewIfNeeded();
        expect(reads.filter(id => id === expected)).toHaveLength(1);
        if (observer) {
          await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
          await expect.poll(() => lastImage.getAttribute('src')).toContain('/cover-dark-' + lastId);
          await expect.poll(() => ready(lastImage)).toBe(true);
          expect(await firstImage.getAttribute('src')).toBeNull();
          await firstImage.scrollIntoViewIfNeeded();
          await expect.poll(() => ready(firstImage)).toBe(true);
          expect(await firstImage.getAttribute('src')).toContain('/cover-dark-');
        }
        expect(commands).toHaveLength(0);
      }, { viewport: { width, height: 600 } });
    }
  }, 45_000);

  it('设计库的屏外文件夹暂缓取图，滚动后显示，移回原处不重复读取', async () => {
    const drafts: DesignEntry[] = Array.from({ length: 16 }, (_, i) => ({
      id: 'DSN-folder-' + i, projectId, comments: [], runs: [], versions: [{
        ...first, title: '稿件 ' + i, group: '分组 ' + i, screens: [currentScreen],
        cover: { id: 'folder-image-' + i, sha256: 'd'.repeat(64), screenId: currentScreen.id, theme: 'light' },
      }],
    }));
    const library = { ...workspace, designs: drafts };
    const css = await layoutStyles(design('&view=folders', library), draftStyles);
    for (const observer of [true, false]) {
      await withDesignBrowser(() => library, async (page, commands) => {
        const reads: string[] = [];
        await page.route(url => url.pathname === '/design', route => route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html data-theme="light"><head><meta charset="UTF-8"><style>' + css + '</style></head>' +
          '<body><div id="root"></div><script src="/fixture-design.js"></script></body></html>',
        }));
        if (!observer) await page.addInitScript(() => Object.defineProperty(window, 'IntersectionObserver', { value: undefined }));
        await page.route(url => url.pathname.includes('/design/artifacts/'), route => {
          reads.push(new URL(route.request().url()).pathname);
          return route.fulfill({ contentType: 'image/png', body: thumbnailPng });
        });
        await page.goto(browserDesignUrl({ view: 'folders' }));
        const images = page.locator('.dw-folder-art img');
        const firstFolderImg = images.first();
        await firstFolderImg.waitFor();
        await firstFolderImg.scrollIntoViewIfNeeded();
        await expect.poll(() => firstFolderImg.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
        expect(await images.count()).toBe(drafts.length);
        const offscreen = await images.evaluateAll(nodes => {
          const active = new Set(
            nodes
              .filter(x => x.getBoundingClientRect().top < innerHeight && x.src)
              .map(x => x.src),
          );
          return nodes.flatMap((image, index) => {
            const name = image.closest('button')!.querySelector('strong')!.textContent!;
            const url = '/api/projects/fixture-design-v2/design/artifacts/folder-image-' + name.slice(3);
            return image.getBoundingClientRect().top >= innerHeight && !active.has(new URL(url, location.href).href)
              ? [{ index, url }] : [];
          });
        });
        expect(offscreen.length).toBeGreaterThan(0);
        const { index, url } = offscreen[0];
        const next = images.nth(index);
        if (observer) {
          expect(await next.getAttribute('src')).toBeNull();
          expect(reads).not.toContain(url);
        } else {
          expect(await next.getAttribute('src')).toContain(url);
        }
        await next.scrollIntoViewIfNeeded();
        await expect.poll(() => next.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
        expect(new URL((await next.getAttribute('src'))!, browserDesignOrigin).pathname).toBe(url);
        await firstFolderImg.scrollIntoViewIfNeeded();
        await next.scrollIntoViewIfNeeded();
        expect(reads.filter(path => path === url)).toHaveLength(1);
        expect(commands).toHaveLength(0);
      }, { viewport: { width: 850, height: 520 } });
    }
  }, 30_000);


  it('设计库自动读取新封面，稿件和文件夹共用私有图片并保持正常打开入口', async () => {
    const title = '自动生成封面的稿件';
    const group = '接入与授权示例';
    const draft: DesignEntry = { id: 'DSN-fixture-auto-cover', projectId, versions: [
      { ...first, title, group, screens: [currentScreen] },
    ], comments: [], runs: [] };
    const library = { ...workspace, designs: [draft] };
    const cover = { id: 'fixture-library-cover', sha256: 'e'.repeat(64), screenId: currentScreen.id, theme: 'light' as const };
    const libraryWithCover = { ...library, designs: [{ ...draft, versions: [{ ...draft.versions[0], cover }] }] };
    const css = await layoutStyles(design('', libraryWithCover) + design('&view=folders', libraryWithCover), draftStyles);

    await withDesignBrowser(() => library, async (page, commands) => {
      const api = `/api/projects/${projectId}/design`;
      const image = `${api}/artifacts/${cover.id}`;
      const reads: URLSearchParams[] = [];
      let finish!: () => void;
      const coverFinished = new Promise<void>(resolve => { finish = resolve; });
      await page.route(url => url.pathname === api, async route => {
        const query = new URL(route.request().url()).searchParams;
        reads.push(query);
        if (query.get('view') === 'summary') {
          if (reads.length === 1) return route.fulfill({ json: { ...library, coverPending: true } });
          await coverFinished;
          return route.fulfill({ json: libraryWithCover });
        }
        return route.fulfill({ json: libraryWithCover });
      });
      await page.route(url => url.pathname === image, route => route.fulfill({ contentType: 'image/png', body: thumbnailPng }));

      const tile = page.locator('.dw-design-card').filter({ hasText: title });
      const folder = page.locator('.dw-folder').filter({ hasText: group });
      try {
        await page.goto(browserDesignUrl());
        await page.evaluate(styles => {
          const style = document.createElement('style');
          style.textContent = styles;
          document.head.append(style);
        }, css);
        await tile.getByText('封面生成中', { exact: true }).waitFor();
        await page.getByTestId('view-mode-folders').click();
        await folder.getByText('封面生成中', { exact: true }).waitFor();
      } finally {
        finish();
      }

      const folderImg = folder.locator('img');
      await folderImg.waitFor();
      await folderImg.scrollIntoViewIfNeeded();
      await expect.poll(() => folderImg.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
      expect(new URL((await folderImg.getAttribute('src'))!, browserDesignOrigin).pathname).toBe(image);
      expect(reads.length).toBeGreaterThanOrEqual(2);
      expect(reads.every(query => query.get('view') === 'summary')).toBe(true);
      expect(await page.locator('.dw-library iframe').count()).toBe(0);
      expect(commands).toHaveLength(0);

      await folder.click();
      await page.waitForURL(url => url.searchParams.get('group') === group);
      const tileImg = tile.locator('img');
      await tileImg.waitFor();
      await expect.poll(() => tileImg.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
      expect(new URL((await tileImg.getAttribute('src'))!, browserDesignOrigin).pathname).toBe(image);
      const open = tile.getByRole('link', { name: '打开稿件 ' + title, exact: true });
      expect(new URL((await open.getAttribute('href'))!, browserDesignOrigin).searchParams.get('design')).toBe(draft.id);
      await open.click();
      await page.waitForURL(url => url.searchParams.get('design') === draft.id);
      await page.getByRole('heading', { name: title, exact: true }).waitFor();
      expect(reads.some(query => query.get('designId') === draft.id)).toBe(true);
      expect(reads.every(query => query.get('view') === 'summary' || query.get('designId') === draft.id)).toBe(true);
      expect(commands).toHaveLength(0);
    });
  }, 20_000);

  it('新版桌面页头一行，手机保留完整版本文案和可用的三个页签', async () => {
    const markup = design(`&design=${guidedDraft.id}&version=18`, guidedWorkspace);
    await withLayout(markup, draftHeaderStyles, async page => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const header = page.locator('.dw-head--v18');
      const tabs = header.getByRole('navigation', { name: '稿件标签' });
      expect((await header.boundingBox())!.height).toBeCloseTo(44, 0);
      expect(shareRow([(await header.locator('.dw-draft-actions').boundingBox())!,
        (await tabs.boundingBox())!])).toBe(true);
      expect(await tabs.evaluate(node => Number.parseFloat(getComputedStyle(node).columnGap))).toBeCloseTo(14.08, 1);
      expect((await tabs.getByRole('button', { name: '记录', exact: true }).boundingBox())!.height).toBeCloseTo(41, 0);
      await page.setViewportSize({ width: 375, height: 812 });
      const mobile = await measureDraftHeader(page, guidedVersion.title);
      checkDraftBounds(mobile, 375);
      expect(shareRow(mobile.titleGroup)).toBe(true);
      expect(shareRow(mobile.actionGroup)).toBe(true);
      expect(mobile.tabOverflow).toBeLessThanOrEqual(1);
    }, { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  }, 15_000);
});

describe('设计的导航与状态', () => {
  it.each([['design-agent', '设计'], ['person', '成员'], [undefined, '未标注']] as const)('迟到补充按结构化身份 %s 展示，忽略称呼与正文中的角色', (kind, label) => {
    const start = { id: 'plan', topic: 'plan', kind: '提议' as const, version: 2, round: 'demo', author,
      goal: 'g', milestone: 'm', parents: [], refs: [], lead: '原来方案', at: '2026-12-03T00:00:00Z' };
    const change = { ...start, id: 'new', topic: 'new', parents: [start.topic], lead: '替换方案',
      change: { from: start.topic, type: '替换' as const, before: start.lead, reason: '易用' }, at: '2026-12-03T02:00:00Z' };
    const reply = { ...start, id: 'late', kind: '回复' as const, author: { ...author, label: '实现同事', kind },
      lead: '实现已经收到，仍需复查。', at: '2026-12-04T03:00:00Z' };
    const draft = { ...historyDraft, recordTopics: [
      { start, latest: reply, facts: [start, reply], count: 2, next: [change.topic] },
      { start: change, latest: change, facts: [change], count: 1, next: [] },
    ] };
    const html = design(`&design=${draft.id}&version=2&tab=log`, { ...historyWorkspace, designs: [draft] });
    const late = html.split('data-node="0"')[1].split('</article>')[0];
    expect(late).toContain('>' + reply.lead + '</button></h2>');
    expect(late.split('<h2>')[0]).toContain(`class="rt-role" data-role="${label}"`);
    expect(late).not.toContain('data-role="实现"');
    expect(html.split('<aside>').at(-1)).toContain('>' + reply.lead + '<small>12/04');
    const followup = html.split('rt-followup')[1].split('</button>')[0];
    expect(followup).toContain(`data-role="${label}"`);
    expect(followup).toContain(reply.lead);
    expect(followup).not.toContain('rt-trace');
    expect(html).toContain('查看 12/03 08:00 原提议');
    expect(html).toContain('12/03 08:00</time> 原提议的 1 条后续');
  });

  it('同一验收项的两端通过不能掩盖其他要求缺证，重复引用只列一次', async () => {
    const { navigationExample } = await import('../../src/routes/preview-workspace-demo.js');
    const { attachRecordTraces } = await import('../../src/services/design-record.js');
    const { missingChecks, nextStep } = await import('../../web/src/pages/design-workspace/record-model');
    const entry = navigationExample();
    entry.frozen = 1;
    delete entry.recordDeployment; // 旧版详情只返回讨论，没有整轮部署清单。
    const run: DesignRun = { id: 'run', version: 1, target: 'installed', upgradeId: entry.upgrade!.id, commit: 'd'.repeat(40), createdAt: at,
      previewUrl: 'https://test.invalid', issues: {}, verdict: 'needs_evidence', openedBy: 'opener',
      cells: (['desktop-light', 'phone-light'] as const).map(slot => ({ slot, status: 'passed', actual: '通过', itemId: 'A-02', imageId: slot })) };
    entry.runs = [run];
    entry.recordTopics = attachRecordTraces(entry, entry.recordTopics!);
    const gaps = missingChecks(entry, run);
    expect(gaps).toEqual(['A-01「两个入口都标明工作区名称，等待时保留项目名」缺少桌面浅色、手机浅色的检查证据']);
    expect(nextStep(entry, entry.versions[0], run).reason).toContain(gaps[0]);
    expect(nextStep(entry, entry.versions[0], run).headline).toBe('还有 1 项待补证');
    expect(missingChecks(entry, { ...run, id: 'another' })).toEqual([]);
  });

  it.each([false, true])('整轮已取证后，区分尚未交编号和复验结论（复验 %s）', async reviewed => {
    const { navigationExample } = await import('../../src/routes/preview-workspace-demo.js');
    const { nextStep } = await import('../../web/src/pages/design-workspace/record-model');
    const entry = navigationExample();
    const version = entry.versions[0];
    delete entry.recordDeployment; // 只核对原有的截图交接路径。
    version.screens = [{ id: 'home', viewport: 'desktop', themes: ['light'], route: '/', name: '首页', impl: '/' }];
    entry.frozen = version.version;
    const commit = 'd'.repeat(40);
    const digests = { digest: 'screen', fixtureDigest: 'dataset' };
    const run: DesignRun = { id: 'run', version: 1, target: 'installed', upgradeId: entry.upgrade!.id, commit, createdAt: at,
      previewUrl: 'https://test.invalid', issues: {}, cells: [], verdict: 'needs_evidence', openedBy: 'opener',
      visual: { 'home/desktop-light': { imageId: 'img', referenceImageId: 'ref', checks: {}, by: 'builder', at, capturedBy: 'cds', commit, dataset: 'dataset' } },
      programEvidence: { 'home/desktop-light': { ...digests, commit, at, by: 'builder', capturedBy: 'cds', dataset: 'dataset',
        ...(reviewed && { review: { ...digests, at, by: 'reviewer', matched: true } }) } } };
    entry.runs = [run];
    expect(nextStep(entry, version, run)).toMatchObject({
      headline: reviewed ? '已复验，待提交编号' : '已取证，待提交编号', action: '提交本轮截图编号',
      after: reviewed ? '提交已有的独立复验结论' : '独立复验剩余 1 组画面',
    });
  });

  it('记录原话的多列表格在手机逐行可读，桌面保留表头和原链接', async () => {
    const body = ['请复核日期', '', '| 现在 | 改成 | 例外 | **怎么查** |', '| --- | --- | --- | --- |',
      '| 确认后仍待复看 | 回到同一条记录 | 暂无结论的画面 | [查看依据](/design?topic=proof) |',
      '| 窄屏 | 保留原文 | 调整为长标题时也应能读到末尾 | 一条足够长的文字用于复核长内容 |'].join('\n');
    const draft = { ...historyDraft, feedback: [{ ...currentFeedback, body }] };
    const input = { ...historyWorkspace, designs: [draft] };
    const params = { design: draft.id, version: '2', tab: 'log' };
    const css = await layoutStyles(design('&' + new URLSearchParams(params), input),
      [...draftHeaderStyles, 'web/src/lib/markdown-table.css', 'web/src/pages/design-workspace/record-timeline.css']);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl(params));
      await applyFixtureStyles(page, css);
      await page.locator('[data-search]').click();
      await page.getByRole('searchbox').fill('复核日期');
      await page.locator('dialog [data-row]').first().click();
      const table = page.locator('dialog .markdown-table-scroll');
      await table.waitFor();
      expect(await table.locator('th').allTextContents()).toEqual(['现在', '改成', '例外', '怎么查']);
      expect(await table.locator('tbody td').count()).toBe(8);
      for (const width of [320, 375, 1280]) {
        await page.setViewportSize({ width, height: 812 });
        const layout = await table.evaluate(el => {
          const [first, last] = [el.querySelector('td')!, el.querySelector('td:last-child')!].map(cell => cell.getBoundingClientRect());
          const box = el.closest('.rt-body')!.getBoundingClientRect();
          return { fits: el.scrollWidth <= el.clientWidth + 1 && last.right <= box.right + 1 && first.left >= box.left - 1,
            stacked: last.top >= first.bottom,
            label: getComputedStyle(el.querySelector('td:last-child')!, '::before').content };
        });
        expect.soft(layout.fits, String(width)).toBe(true);
        expect.soft(layout.stacked).toBe(width < 768);
        if (width < 768) expect.soft(layout.label).toContain('怎么查');
        const link = table.getByRole('link', { name: '查看依据' });
        expect(await link.getAttribute('href')).toBe('/design?topic=proof');
        await link.click({ trial: true });
      }
    }, { viewport: { width: 375, height: 812 } });
  }, 30_000);

  it('手机从记录打开导航与设计延续档案，44 像素触区的边缘仍命中原操作', async () => {
    const longTitle = '切换稿件后仍需保留上个版本的反馈记录和来源，能从原来的位置读到完整的长标题、处理进展和下一步';
    const general = { ...currentFeedback, screenId: undefined, id: 'FDB-fixture-general', title: longTitle };
    const input = { ...historyWorkspace, designs: [{ ...historyDraft, feedback: [...(historyDraft.feedback ?? []), general] }] };
    const params = { design: historyDraft.id, version: '2', tab: 'log' };
    const css = await layoutStyles(design('&' + new URLSearchParams(params), input),
      [...draftHeaderStyles, 'web/src/styles/cds-borderless-surface.css', 'web/src/pages/design-workspace/design-control.css',
        'web/src/pages/design-workspace/design-archive.css', 'web/src/pages/design-workspace/record-timeline.css']);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl(params));
      await applyFixtureStyles(page, css);
      // 手指落在按钮旁边时浏览器可能吸附到最近按钮，直接核对落点并用精确指针触发。
      const checkTargets = async (selector: string) => {
        const nodes = page.locator(selector);
        expect(await nodes.count(), selector).toBeGreaterThan(0);
        for (const node of await nodes.all()) {
          await node.evaluate(el => el.scrollIntoView({ block: 'center' }));
          const target = await node.evaluate(el => {
            const r = el.getBoundingClientRect();
            const x = r.x + r.width / 2, y = r.y + r.height / 2;
            const hits = [-21.5, 0, 21.5].every(dx => [-21.5, 0, 21.5].every(dy =>
              el.contains(document.elementFromPoint(x + dx, y + dy))));
            return { name: el.getAttribute('aria-label') || el.id || el.textContent, hits };
          });
          expect.soft(target.hits, String(target.name)).toBe(true);
        }
      };
      await page.locator('.cds-topbar-burger').click();
      const close = page.getByRole('button', { name: '关闭导航' });
      await close.click({ trial: true });
      await checkTargets('.cds-mobile-drawer-panel :is(.cds-rail-item, .cds-site-notice-trigger)');
      await checkTargets('.cds-mobile-drawer-head .cds-icon-button');
      const corner = await close.boundingBox();
      await page.mouse.click(corner!.x + corner!.width / 2 + 21, corner!.y + corner!.height / 2 + 21);
      await page.locator('.cds-mobile-drawer.is-open').waitFor({ state: 'detached' });

      await page.locator('[data-archive]').click();
      const details = page.locator('dialog .da-material');
      await details.waitFor();
      await checkTargets('dialog .da summary:visible');
      await checkTargets('dialog #da-screen');
      const summary = details.locator('summary');
      await summary.scrollIntoViewIfNeeded();
      const box = await summary.boundingBox();
      await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2 - 21);
      expect(await details.evaluate(node => node.hasAttribute('open'))).toBe(true);
      await checkTargets('dialog .da-material button.da-link');
      expect(await page.locator('#da-screen').evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);

      await page.setViewportSize({ width: 320, height: 640 });
      await page.locator('dialog .da summary').filter({ hasText: '其他未结反馈' }).click();
      const title = page.locator('dialog .da-link').filter({ hasText: longTitle });
      expect(await title.locator('span').getAttribute('title')).toContain(longTitle);
      expect(await title.evaluate(el => el.getBoundingClientRect().height)).toBeLessThanOrEqual(36);
      await checkTargets('dialog .da details:last-child button.da-link');
      await page.locator('dialog [data-close]').click();
      await page.locator('[data-all]').click();
      await page.locator('[data-record-menu]').click();
      await page.locator('dialog [data-time-index]').click();
      const jump = page.locator('dialog [data-jump]').filter({ hasText: longTitle.slice(0, 10) });
      expect(await jump.locator('span').getAttribute('title')).toContain(longTitle);
      expect(await jump.evaluate(el => el.getBoundingClientRect().height)).toBeLessThanOrEqual(36);
      expect(await jump.locator('small').isVisible()).toBe(true);
      await checkTargets('dialog nav [data-jump]');
    }, { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' });
  }, 30_000);

  it('记录工具复用稿件页头，手机和桌面都能切换记录、打开旧入口和选版', async () => {
    const input = { ...historyWorkspace, designs: [historyDraft] };
    const params = { design: historyDraft.id, version: '2', tab: 'log' };
    const css = await layoutStyles(design('&' + new URLSearchParams(params), input),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/design-control.css', 'web/src/pages/design-workspace/record-timeline.css']);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl(params));
      await applyFixtureStyles(page, css);
      const tools = page.getByRole('group', { name: '记录工具' });
      await tools.waitFor();
      expect(await page.locator('.rt .rt-top').count()).toBe(0);
      expect(await page.getByRole('combobox', { name: '稿件版本' }).count()).toBe(1);
      for (const width of [320, 360, 375, 390, 430, 640, 736, 767, 768, 853, 1024, 1280, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        await expect.poll(() => tools.locator('[data-record-menu]').count()).toBe(width < 768 ? 1 : 0);
        if (width < 768) expect.soft((await tools.boundingBox())?.height, String(width)).toBeLessThanOrEqual(44);
        const sizes = await tools.locator('button').evaluateAll(nodes => nodes.map(node => {
          const { top, bottom, height } = node.getBoundingClientRect();
          return { top, bottom, height };
        }).filter(rect => rect.height > 0));
        expect(sizes.length).toBeGreaterThan(2);
        for (const key of ['top', 'bottom', 'height'] as const) {
          const edges = sizes.map(rect => rect[key]);
          expect.soft(Math.max(...edges) - Math.min(...edges), width + ' ' + key).toBeLessThanOrEqual(1);
        }
        if (width < 768) {
          expect.soft(sizes.every(rect => rect.height >= 34 && rect.height <= 36)).toBe(true);
          const tabs = await page.locator('.rt-bar .dw-tab').evaluateAll(nodes => nodes.map(node => {
            const rect = node.getBoundingClientRect();
            const badge = node.querySelector('.dw-tab-todo');
            return { center: rect.y + rect.height / 2,
              clipped: badge && (badge.scrollWidth > badge.clientWidth + 1 || badge.getBoundingClientRect().right > rect.right + 1) };
          }));
          expect.soft(tabs.length).toBeGreaterThan(0);
          for (const tab of tabs) {
            expect.soft(Math.abs(tab.center - (sizes[0].top + sizes[0].bottom) / 2), String(width)).toBeLessThanOrEqual(1);
            expect.soft(tab.clipped, String(width)).toBeFalsy();
          }
          const misses = await page.locator('.rt-tools button, .rt-bar .dw-tab').evaluateAll(nodes => nodes.filter(node => {
            const r = node.getBoundingClientRect();
            if (!r.width) return false;
            const x = r.x + r.width / 2, y = r.y + r.height / 2;
            return [-21, 0, 21].some(dx => [-21, 0, 21].some(dy => !node.contains(document.elementFromPoint(x + dx, y + dy))));
          }).map(node => node.getAttribute('aria-label')));
          expect.soft(misses, String(width)).toEqual([]);
          const top = await page.locator('.cds-topbar .dw-mobile-draft').evaluate(bar => {
            const shell = bar.closest('.cds-topbar')!;
            const bottom = document.querySelector('.rt-bar')!.getBoundingClientRect().bottom;
            const misses = [...shell.querySelectorAll<HTMLElement>(
              '.cds-topbar-burger, .dw-crumb a, .dw-crumb select, select.dw-version-select, .dw-draft-actions > button, .dw-info > summary'
            )].filter(el => {
              const box = el.getBoundingClientRect();
              if (!box.width) return false;
              return [-21.5, 0, 21.5].some(dx => [-21.5, 0, 21.5].some(dy =>
                !el.contains(document.elementFromPoint(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy))));
            }).map(el => el.getAttribute('aria-label'));
            const select = bar.querySelector('select.dw-version-select')!;
            const hit = select.getBoundingClientRect();
            const frame = select.closest('.dw-version-select-shell')!.getBoundingClientRect();
            const status = bar.querySelector('.dw-draft-heading .dw-status')!;
            return { bottom, misses, center: Math.abs(hit.y + hit.height / 2 - frame.y - frame.height / 2), height: hit.height,
              statusSize: parseFloat(getComputedStyle(status).fontSize) };
          });
          expect.soft(top.bottom, String(width)).toBeLessThanOrEqual(112);
          expect.soft(await page.locator('.cds-topbar .dw-crumb-mobile:visible').count(), String(width)).toBe(width < 640 ? 1 : 0);
          expect.soft(await page.locator('.rt article > time:visible').count(), String(width)).toBe(0);
          expect.soft(await page.locator('.rt article > small > .rt-mobile:visible').count(), String(width)).toBeGreaterThan(0);
          expect.soft(top.misses, String(width)).toEqual([]);
          expect.soft(top.statusSize, String(width)).toBeGreaterThanOrEqual(12);
          expect.soft(top.height, String(width)).toBeGreaterThanOrEqual(44);
          expect.soft(top.center, String(width)).toBeLessThanOrEqual(1);
        }
        const result = await page.locator('.rt-bar').evaluate(head => {
          const bounds = head.getBoundingClientRect();
          const rects = [...head.querySelectorAll('button,select,summary')].map(el => el.getBoundingClientRect())
            .filter(rect => rect.width && rect.height);
          const overlap = rects.some((a, i) => rects.slice(i + 1).some(b =>
            Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
            Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1));
          const obscured = [...head.querySelectorAll('.rt-tools button')].some(button => {
            const rect = button.getBoundingClientRect();
            return rect.width && !button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          });
          return { height: bounds.height, overlap, obscured, overflow: head.scrollWidth > head.clientWidth + 1 };
        });
        expect.soft(result.obscured, String(width)).toBe(false);
        expect.soft(result.overlap, String(width)).toBe(false);
        expect.soft(result.overflow, String(width)).toBe(false);
        expect.soft(result.height, String(width)).toBeLessThanOrEqual(width >= 1021 ? 48 : width >= 768 ? 92 : 112);
      }
      await page.setViewportSize({ width: 375, height: 812 });
      await page.getByLabel('更多稿件操作', { exact: true }).click();
      const info = page.getByRole('dialog', { name: '稿件信息和操作' });
      await info.waitFor();
      expect(await info.evaluate(el => {
        const { x, y, width } = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(x + width / 2, y + 30))
          && getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)' && el.scrollWidth <= el.clientWidth + 1;
      })).toBe(true);
      await page.getByLabel('更多稿件操作', { exact: true }).click();
      await tools.locator('[data-all]').click();
      expect(await page.locator('.rt-scroll').getAttribute('data-view')).toBe('all');
      await tools.locator('[data-key]').click();
      const menu = tools.getByRole('button', { name: '更多记录工具' });
      await menu.click();
      await page.keyboard.press('Escape');
      await expect.poll(() => menu.evaluate(el => el === document.activeElement)).toBe(true);
      await menu.click();
      await page.getByRole('dialog', { name: '记录工具' }).getByRole('button', { name: '按版本' }).click();
      await page.waitForURL(url => url.searchParams.get('log') === 'versions');
      await page.getByRole('tablist', { name: '记录' }).getByRole('tab', { name: '关键决策' }).click();
      await menu.click();
      await page.getByRole('dialog', { name: '记录工具' }).getByRole('button', { name: '反馈和资料' }).click();
      await page.waitForURL(url => url.searchParams.get('log') === 'delivery');
    });
  }, 30_000);

  it('手机记录页完整显示待接收人，交接入口和记录工具可分别操作', async () => {
    const input = { ...historyWorkspace, designs: [{ ...historyDraft, control: {
      state: 'waiting' as const, control: { id: 'turn', givenAt: at, note: '请核对证据',
        holder: { id: 'art', label: 'design-review', kind: 'design-agent' as const },
        from: { id: 'build', label: '实现', kind: 'impl-agent' as const } },
      text: '', events: [], needsAttention: false,
    } }] };
    await withLayout(design(`&design=${historyDraft.id}&version=2&tab=log`, input),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/design-control.css', 'web/src/pages/design-workspace/record-timeline.css'],
      async page => {
        const pending = page.locator('[data-action="control-open"]');
        expect(await pending.locator('b').innerText()).toContain('design-review');
        expect(await pending.locator('b').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await pending.click({ trial: true });
        await page.getByRole('button', { name: '搜索原话' }).click({ trial: true });
      }, { viewport: { width: 375, height: 812 }, hasTouch: true });
  });

  it('记录页后续计划给操作单独一行，手机也能读出接手顺序并操作原入口', async () => {
    const { navigationExample } = await import('../../src/routes/preview-workspace-demo.js');
    const draft: DesignEntry = { ...navigationExample(), projectId, frozen: 1 };
    draft.recordDeployment = { ...draft.recordDeployment!, version: 1, target: 'installed', status: 'changed', runId: 'old' };
    delete draft.control;
    await withLayout(design(`&design=${draft.id}&version=1&tab=log`, { ...workspace, designs: [draft] }),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/design-control.css', 'web/src/pages/design-workspace/record-timeline.css'],
      async page => {
        const plan = page.locator('.rt-future');
        const heading = plan.getByRole('heading', { name: /设计智能体.*先在原反馈交给实现智能体/ });
        expect(await plan.locator('p').first().innerText()).toContain('尚未指派。接收后仅重查变化项，再交设计方独立复验');
        for (const width of [375, 320, 1280]) {
          await page.setViewportSize({ width, height: 812 });
          const layout = await heading.evaluate(el => {
            const action = document.createRange();
            action.selectNodeContents(el.lastChild!);
            const rect = action.getBoundingClientRect();
            return {
              separate: el.querySelector('.rt-role')!.getBoundingClientRect().bottom <= rect.top,
              oneLine: rect.height > 0 && rect.height <= parseFloat(getComputedStyle(el).lineHeight) + 1,
              fits: el.scrollWidth <= el.clientWidth + 1,
            };
          });
          expect(layout, `计划宽度 ${width}`).toEqual({ separate: true, oneLine: true, fits: true });
          await plan.locator('[data-plan]').click({ trial: true });
          await plan.getByRole('button', { name: '前往验收' }).click({ trial: true });
        }
      }, { viewport: { width: 375, height: 812 }, hasTouch: true });
  });

  it('换版后记录与单链接按同一持有人安排下一步，旧反馈和发起者都不会顶替持有人', async () => {
    const { navigationExample } = await import('../../src/routes/preview-workspace-demo.js');
    const draft: DesignEntry = { ...navigationExample(), projectId, frozen: 1 };
    const holder = { id: 'art', label: '设计', kind: 'design-agent' as const };
    const from = { id: 'build', label: '实现', kind: 'impl-agent' as const };
    draft.recordDeployment = { ...draft.recordDeployment!, version: 1, target: 'installed', status: 'changed', runId: 'old' };
    const next = () => {
      const card = design(`&design=${draft.id}&version=1&tab=log`, { ...workspace, designs: [draft] })
        .split('data-node="-1"')[1].split('class="rt-next"')[1].split('</div>')[0];
      expect(card).toContain('data-next');
      return text(card);
    };
    draft.control = { state: 'waiting', control: { id: 'turn', givenAt: at, holder, from, note: '旧提交直接签收' },
      text: '', events: [], needsAttention: false };
    expect(next()).toMatch(/设计智能体.*先接收.*实现智能体.*仅重查变化项/);
    expect(next()).not.toContain('直接签收');
    const future = text(design(`&design=${draft.id}&version=1&tab=log`, { ...workspace, designs: [draft] })
      .split('data-node="-2"')[1].split('</article>')[0]);
    expect(future.match(/先接收本次交接/g)).toHaveLength(1);
    expect(future).toMatch(/设计智能体.*先接收.*实现智能体.*仅重查变化项/);
    draft.control.state = 'working';
    expect(next()).toContain('已接收');
    draft.control.state = 'stalled';
    expect(next()).toContain('核对会话是否中断');
    draft.control.state = 'waiting';
    draft.control.control = { ...draft.control.control!, holder: from, from: holder };
    expect(next()).toMatch(/实现智能体.*先接收.*设计智能体.*独立复验/);
    delete draft.control;
    expect(next()).toContain('尚未指派');
  });

  it('部署信息只认同版在线核对，部署成功不能证明功能通过，换提交不能沿用签收', async () => {
    const { navigationExample } = await import('../../src/routes/preview-workspace-demo.js');
    const draft = { ...navigationExample(), frozen: 1, projectId, pullRequest: 17 };
    const show = () => text(design(`&design=${draft.id}&version=1&tab=log`, { ...workspace, designs: [draft] })
      .split('data-node="-1"')[1].split('</article>')[0]);
    draft.recordDeployment = { ...draft.recordDeployment!, target: 'preview', status: 'verified', pullRequest: 17, commit: 'a'.repeat(40) };
    expect(show()).toContain('PR #17');
    expect(show()).toContain('aaaaaaaaaa');
    expect(show()).toContain('仅提出验收要求');
    expect(show()).not.toContain('已实现，待验收');
    draft.recordDeployment.version = 2;
    expect(show()).not.toContain('aaaaaaaaaa');
    draft.runs = [{ id: 'old', version: 1, upgradeId: draft.upgrade!.id, pullRequest: 17, createdAt: at,
      previewUrl: 'https://test.invalid', commit: 'b'.repeat(40), signed: { at, by: author.id, verdict: 'passed' },
      issues: {}, cells: [], verdict: 'passed' }];
    draft.recordDeployment = { ...draft.recordDeployment, version: 1, status: 'changed', runId: 'old' };
    expect(show()).toContain('部署已变化');
    expect(show()).toContain('查看上轮判定');
    expect(show()).not.toContain('本轮已签收');
    draft.recordDeployment = { ...draft.recordDeployment, status: 'unverified', commit: undefined };
    expect(show()).toContain('尚未核实');
    expect(show()).toContain('原证据待核对');
    expect(show()).not.toContain('2 项缺证');
    expect(show()).not.toContain('本轮已签收');
  });

  it.each([['implemented', '已实现，待验收'], ['accepted', '已验收'], ['partial', '证据不全'],
    ['failed', '验收未通过'], ['invalid', '证据无效']] as const)('首屏单项进度 %s 不被整轮待交图或发言角色覆盖', async (stage, label) => {
    const { navigationExample } = await import('../../src/routes/preview-workspace-demo.js');
    const draft = { ...navigationExample(), projectId };
    const reply = draft.recordTopics![0].latest;
    const progress = { stage, reason: '本轮两端检查依据' };
    reply.trace = { ...reply.trace!, progress, result: '待交图', items: reply.trace!.items.map(item => ({ ...item, progress })) };
    const html = design(`&design=${draft.id}&version=1&tab=log`, { ...workspace, designs: [draft] });
    const now = html.split('data-node="-1"')[1].split('</article>')[0];
    const followup = now.split('rt-followup')[1].split('</button>')[0];
    expect(followup).toContain('data-stage="' + stage + '"');
    expect(text(followup)).toContain(label);
    expect(text(followup)).toContain('本轮两端检查依据');
    expect(text(followup)).toContain('验收项 A-02');
    expect(text(followup)).not.toContain('待交图');
  });

  it.each([1, 2])('V%i 调整选定方案时仍可从 V1 对照旧提议和后补反馈', async version => {
    const { navigationExample } = await import('../../src/routes/preview-workspace-demo.js');
    const { attachRecordTraces } = await import('../../src/services/design-record.js');
    const draft = { ...navigationExample(), projectId };
    const topics = draft.recordTopics!;
    const chosen = topics.find(row => row.start.change?.type === '替换')!;
    const adjustment = { ...chosen.start, id: 'adjust', topic: 'adjust', version, parents: [chosen.start.topic],
      at: '2026-12-05T04:00:00.000Z', lead: '微调入口间距',
      change: { type: '调整' as const, from: chosen.start.topic, before: chosen.start.lead, reason: '留出点击空间' } };
    chosen.next.push(adjustment.topic);
    topics.push({ start: adjustment, latest: adjustment, facts: [adjustment], count: 1, next: [] });
    draft.recordTopics = attachRecordTraces(draft, topics);
    const html = design(`&design=${draft.id}&version=1&tab=log`, { ...workspace, designs: [draft] });
    const now = html.split('data-node="-1"')[1].split('</article>')[0];
    expect(text(now)).toContain('选定方案 ' + chosen.start.lead);
    expect(now).toContain('rt-followup');
    expect(now).toContain('手机直达后，返回时仍要选中原项目');
    expect(html).toContain('rt-continuity');
    expect(html).toContain(adjustment.lead);
  });

  it.each(['替换', '作废', '删除'] as const)('选定方案再次被%s后，原提议的迟到回复不能把中间方案标成当前方案', async type => {
    const { navigationExample } = await import('../../src/routes/preview-workspace-demo.js');
    const { attachRecordTraces } = await import('../../src/services/design-record.js');
    const draft = { ...navigationExample(), projectId };
    const topics = draft.recordTopics!;
    const middle = topics.find(row => row.start.change?.type === '替换')!;
    const change = { ...middle.start, id: 'third', topic: 'third', parents: [middle.start.topic],
      at: '2026-12-03T04:00:00.000Z', lead: type === '替换' ? '改从侧栏进入' : '取消工作区入口',
      change: { type, from: middle.start.topic, before: middle.start.lead, reason: '调整入口位置' } };
    middle.next.push(change.topic);
    topics.push({ start: change, latest: change, facts: [change], count: 1, next: [] });
    draft.recordTopics = attachRecordTraces(draft, topics);
    const html = design(`&design=${draft.id}&version=1&tab=log`, { ...workspace, designs: [draft] });
    expect(html).toContain('手机直达后，返回时仍要选中原项目');
    expect(html).toContain('验收项 A-02');
    expect(html).not.toContain('rt-followup');
    expect(html).not.toContain('rt-continuity');
    const now = text(html.split('data-node="-1"')[1].split('</article>')[0]);
    expect(now).not.toContain('选定方案 ' + middle.start.lead);
    if (type === '替换') expect(now).toContain('选定方案 ' + change.lead);
  });

  it('已登录的混合设计库只对演示稿显示只读说明与记录，普通稿保留原操作', () => {
    const example = { ...unbound, readOnlyDemo: true as const };
    const library = design('', { ...workspace, designs: [bound, example] });
    expect(library).toContain('发布稿件');
    expect(library).toContain('打开稿件 ' + unboundTitle);
    expect(library).toContain('打开稿件 ' + boundTitle);
    expect(library).not.toContain('大屏查看 ' + unboundTitle);
    const detail = { ...workspace, designs: [example],
      permissions: { ...workspace.permissions, review: false, write: false, sign: false, steward: false, feedback: false } };
    const path = '&design=' + example.id;
    expect(design(path, detail)).toContain('查看记录');
    expect(design(path + '&tab=log', detail)).toContain('aria-label="只读演示"');
    expect(design(path, detail)).not.toContain('aria-label="稿件标签"');
    expect(design('&design=' + bound.id, workspace)).toContain('aria-label="稿件标签"');
  });

  it('在三个标签下保留旧预览、对比、说明和交付验收入口', () => {
    const tabs = { preview: '交付', diff: '交付', delivery: '交付', accept: '验收', rationale: '交付', spec: '交付', notes: '交付', need: '交付', log: '记录' };
    for (const [legacy, label] of Object.entries(tabs)) {
      const html = design(`&design=${historyDraft.id}&version=2&tab=${legacy}`, historyWorkspace);
      const navigation = html.match(/<nav\b[^>]*aria-label="稿件标签"[^>]*>(.*?)<\/nav>/)?.[1] ?? '';
      expect([...navigation.matchAll(/<button\b/g)]).toHaveLength(3);
      expect(navigation).toMatch(new RegExp(`aria-current="true"[^>]*>${label}`));
    }
    const oldChecks = design(`&design=${historyDraft.id}&version=2&tab=delivery&part=checks`, historyWorkspace);
    expect(oldChecks).toContain('data-item="steps"');
  });

  it('文件夹封面在首屏没有实拍时使用当前版本同主题的可用截图', () => {
    const overview = historyScreen('cover-overview', '封面首屏');
    const settings = historyScreen('cover-settings', '封面设置页');
    const version: DesignVersion = { ...second, screens: [overview, settings], renders: {
      [overview.id]: { dark: { id: 'fixture-cover-overview-dark', sha256: '4'.repeat(64) } },
      [settings.id]: { light: { id: 'fixture-cover-settings-light', sha256: '5'.repeat(64) } },
    } };
    const library = { ...workspace, designs: [{ ...bound, versions: [first, version] }] };
    const html = design('&view=folders', library);
    const folder = html.match(/<button[^>]*class="dw-folder dw-surface"[^>]*>.*?<\/button>/)?.[0];

    expect(folder).toContain('/artifacts/fixture-cover-settings-light');
    expect(folder).not.toContain('fixture-cover-overview-dark');
    expect(folder).not.toContain('<iframe');
  });

  it.each(['light', 'dark'] as const)('设计库缩略图跟随 CDS 的%s，缺这一套时才用另一套', theme => {
    const shot = (id: string, color: 'light' | 'dark') => ({ id, sha256: '6'.repeat(64), screenId: currentScreen.id, theme: color });
    const both = { ...second, screens: [currentScreen], renders: undefined, cover: shot('fixture-cover-light', 'light'), coverDark: shot('fixture-cover-dark', 'dark') };
    const tile = (version: DesignVersion) => design('&mode=cards', { ...workspace, designs: [{ ...bound, versions: [version] }] }, theme);
    const other = theme === 'light' ? 'dark' : 'light';
    expect(tile(both)).toContain(`/artifacts/fixture-cover-${theme}`);
    expect(tile(both)).not.toContain(`/artifacts/fixture-cover-${other}`);
    expect(tile({ ...both, coverDark: undefined })).toContain('/artifacts/fixture-cover-light');
  });

  it('展示 V2 与登记基线 V1 的关系，当前稿只读时仍可回看基线', () => {
    const url = `&design=${historyDraft.id}&version=2`;
    const html = design(url, historyWorkspace);
    expect(html).toContain('V2 · 最新 · 基线 V1');
    expect(html).not.toContain('实现仍按基线');
    expect(html).toContain('aria-label="更多稿件操作"');
    const reader = design(url, { ...historyWorkspace, permissions: { ...workspace.permissions, review: false, steward: false } });
    expect(reader).not.toContain('data-action="freeze"');
    expect(reader).toContain('实施基线');
  });
});

function render(Page: ComponentType, url: string, input = workspace, theme = 'light'): string {
  vi.stubGlobal('document', { documentElement: { dataset: { theme } } });
  vi.mocked(usePlanningRead).mockImplementation(endpoint => {
    if (endpoint === '/api/projects' || endpoint === '/api/projects?view=workspace-picker') {
      return { loading: false, data: { projects: [{ id: projectId, name: '虚拟工程项目' }] } };
    }
    if (endpoint?.split('?')[0] === `/api/projects/${projectId}/design`) return { loading: false, data: input };
    if (endpoint === `/api/projects/${projectId}/planning?view=history`) {
      return { loading: false, data: { projectId, decisions: [recap] } };
    }
    if (endpoint === `/api/projects/${projectId}/planning`) return { loading: false, data: board };
    if (endpoint === `/api/projects/${projectId}/planning?timeline=1`) {
      return { loading: false, data: { ...board, timeline: { debts: [], debtEvents: [] } } };
    }
    return { loading: false };
  });
  const report = console.error;
  const serverWarning = vi.spyOn(console, 'error').mockImplementation((message: unknown, ...args: unknown[]) => {
    if (typeof message !== 'string' || !message.startsWith('Warning: useLayoutEffect does nothing on the server')) report(message, ...args);
  });
  try {
    return renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [url] }, createElement(Page)));
  } finally {
    serverWarning.mockRestore();
  }
}

function design(query = '', input = workspace, theme = 'light'): string {
  return render(DesignWorkspacePage, `/design?project=${projectId}${query}`, input, theme);
}

function text(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function visibleText(html: string): string {
  return text(html.replace(/<details\b(?![^>]*\bopen\b)[^>]*>([\s\S]*?)<\/details>/g, (_, contents: string) =>
    contents.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/)?.[1] ?? ' '));
}

async function layoutStyles(markup: string, cssFiles: string[]) {
  const styles = await Promise.all(['web/src/index.css', ...cssFiles].map(file => readFile(file, 'utf8')));
  const postcss = fromWeb('postcss');
  const tailwind = fromWeb('tailwindcss');
  const loadConfig = fromWeb('tailwindcss/loadConfig');
  const { css } = await postcss([tailwind({
    ...loadConfig(path.resolve('web/tailwind.config.js')),
    content: [{ raw: markup, extension: 'html' }],
  }), fromWeb('autoprefixer')]).process(styles.join('\n'), { from: path.resolve('web/src/index.css') });
  return css;
}

async function applyFixtureStyles(page: Page, css: string) {
  await page.evaluate(styles => {
    const tag = document.createElement('style');
    tag.textContent = styles;
    document.head.append(tag);
  }, css);
}

async function checkAcceptanceLayout(page: Page, name: string) {
  const panel = page.locator('.dw-acceptance');
  const width = await panel.evaluate(node => ({ visible: node.clientWidth, content: node.scrollWidth }));
  expect(width.visible).toBeGreaterThan(0);
  expect(width.content).toBeLessThanOrEqual(width.visible + 1);
  const evidence = process.env.CDS_DESIGN_QA_EVIDENCE;
  if (evidence) await panel.screenshot({ path: path.join(evidence, `${name}.png`), animations: 'disabled' });
}

async function withLayout(markup: string, cssFiles: string[], check: (page: Page) => Promise<void>, options?: BrowserContextOptions) {
  const css = await layoutStyles(markup, cssFiles);
  const page = await fixturePage(options);
  try {
    await page.route('**/*', routed => routed.abort());
    // Compile the AppShell utilities so the fixture measures the same workspace width as the application.
    await page.setContent(`<!doctype html><html data-theme="light"><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>${css}</style></head><body><div id="root">${markup}</div></body></html>`);
    await check(page);
  } finally {
    await page.close();
  }
}

type RecordedDesignCommand = Record<string, unknown> & { type: string };
type FixtureView = { kind: 'library' } | { kind: 'brief'; designKey: string; sharedAt: string }
  | { kind: 'design'; designId: string; version: number; feedbackAt?: string };
const browserDesignOrigin = 'http://127.0.0.1:1';
let browserDesignScript: Promise<string> | undefined;

function getBrowserDesignScript() {
  return browserDesignScript ??= build({
    stdin: {
      contents: `import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { BrowserRouter } from 'react-router-dom';
        import { RouteMotion } from './src/components/layout/RouteMotion';
        import { DesignWorkspacePage } from './src/pages/DesignWorkspacePage';
        createRoot(document.getElementById('root')).render(
          React.createElement(BrowserRouter, null, React.createElement(RouteMotion), React.createElement(DesignWorkspacePage)));
      `,
      resolveDir: path.resolve('web'),
    },
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
  }).then(result => result.outputFiles[0].text);
}

async function withDesignBrowser(input: (url?: URL) => DesignWorkspace,
  check: (page: Page, commands: RecordedDesignCommand[], views: FixtureView[]) => Promise<void>, options?: BrowserContextOptions) {
  const script = await getBrowserDesignScript();
  const page = await fixturePage(options);
  try {
    page.setDefaultTimeout(8000);
    page.setDefaultNavigationTimeout(15_000);
    const commands: RecordedDesignCommand[] = [];
    const views: FixtureView[] = [];
    const viewer = structuredClone(input().viewer);
    const designPath = `/api/projects/${projectId}/design`;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== browserDesignOrigin) return route.abort();
      if (url.pathname === '/fixture-design.js') return route.fulfill({ body: script, contentType: 'text/javascript' });
      if (url.pathname === '/design') return route.fulfill({ contentType: 'text/html', body:
        `<!doctype html><html data-theme="${options?.colorScheme === 'dark' ? 'dark' : 'light'}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>` +
        '<body><div id="root"></div><script src="/fixture-design.js"></script></body></html>',
      });
      if (url.pathname === '/api/projects') {
        return route.fulfill({ json: { projects: [{ id: projectId, name: '虚拟工程项目' }] } });
      }
      if (url.pathname === designPath && url.searchParams.get('view') === 'assignees') {
        return route.fulfill({ json: { projectId, items: [{ id: 'fixture-handler', label: '项目交接方', kind: 'person' }] } });
      }
      if (url.pathname === designPath) return route.fulfill({ json: { ...input(url), ...(viewer ? { viewer } : {}) } });
      if (url.pathname === `${designPath}/viewed` && viewer && route.request().method() === 'POST') {
        const view: FixtureView = route.request().postDataJSON();
        views.push(view);
        if (view.kind === 'brief') viewer.briefs[view.designKey] = view.sharedAt;
        if (view.kind === 'design') {
          const prior = viewer.designs[view.designId];
          viewer.designs[view.designId] = { version: Math.max(prior?.version ?? 0, view.version),
            feedbackAt: [prior?.feedbackAt ?? '', view.feedbackAt ?? ''].sort().at(-1) };
        }
        return route.fulfill({ json: { projectId, viewer } });
      }
      if ([`${designPath}/commands`, `${designPath}/feedback`].includes(url.pathname) && route.request().method() === 'POST') {
        const command: RecordedDesignCommand = route.request().postDataJSON();
        commands.push(command);
        const upgradeId = command.type === 'implementation.switch'
          ? input().designs.find(row => row.id === command.designId)?.upgrade?.id : undefined;
        return route.fulfill({ json: { projectId, ...(upgradeId ? { result: {
          type: command.type, designId: command.designId, version: command.version, upgradeId,
        } } : {}) } });
      }
      return route.abort();
    });
    await check(page, commands, views);
  } finally {
    await page.close();
  }
}

it('多人追加画框后演示仍能直达最后一帧，切换和变宽变窄都能看到画面与当前标签', async () => {
  const data = { ...workspace, designs: [], boards: undefined };
  const board = {
    id: 'BRD-E28B', projectId, revision: 7, title: '多人追加的演示画板与不同版本的处理方案', author,
    visibility: 'team', defaultLayout: 'row', deviceHint: '', createdAt: at, updatedAt: at,
    frames: Array.from({ length: 40 }, (_, i) => ({
      id: 'frame-' + i, code: 'E' + (i + 1), file: 'draft-' + i + '.html',
      title: '多人共同修订的第三版页面与历史记录', x: i * 400, y: 0,
      width: 375, height: 812, html: '<main>手机页面</main>',
    })),
  };
  const list = { ...board, frames: board.frames.map(f => ({ ...f, html: '', htmlOmitted: true })) };
  const css = await layoutStyles(design('', data), [...draftHeaderStyles, 'web/src/pages/design-workspace/design-board.css']);
  await withDesignBrowser(() => data, async page => {
    await page.route('**/design/boards**', route => route.fulfill({ json: {
      projectId, ...(new URL(route.request().url()).pathname.endsWith('/boards') ? { boards: [list] } : { board }),
    } }));
    await page.goto(browserDesignUrl({ board: board.id, frame: 'E40', mode: 'present' }));
    await page.getByTestId('present-mobile-topbar').waitFor();
    const switcher = page.getByTestId('present-sheet-switcher');
    expect(await switcher.innerText()).toContain(board.title);
    await applyFixtureStyles(page, css);
    const check = async (code: string) => {
      const tab = page.getByTestId('present-tab-' + code);
      await expect.poll(() => tab.getAttribute('aria-pressed')).toBe('true');
      await expect.poll(() => tab.getAttribute('data-reel-state')).toBe('current');
      await expect.poll(() => tab.evaluate(button => {
        const tabs = button.parentElement!;
        const header = document.querySelector<HTMLElement>('.db-present-header')!;
        const reel = document.querySelector<HTMLElement>('[data-testid="present-filmstrip"]')!;
        const prevBtn = document.querySelector<HTMLElement>('[data-testid="present-prev-btn"]')!;
        const nextBtn = document.querySelector<HTMLElement>('[data-testid="present-next-btn"]')!;
        const stage = document.querySelector('.db-present-stage-box')!.getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        const reelRect = reel.getBoundingClientRect();
        const track = tabs.getBoundingClientRect();
        const active = button.getBoundingClientRect();
        const prevRect = prevBtn.getBoundingClientRect();
        const nextRect = nextBtn.getBoundingClientRect();
        return {
          noTopFrameTabs: header.querySelector('[data-testid^="present-tab-"]') === null,
          headerWidthFits: header.scrollWidth <= header.clientWidth + 1,
          compactHeader: header.clientHeight < 84,
          dualArrowsFlankStage: prevRect.left < nextRect.left && prevRect.width >= 34 && nextRect.width >= 34,
          singleRow: track.height < 64,
          activeInView: active.left >= track.left - 2 && active.right <= track.right + 2,
          visible: stage.height > innerHeight / 2 && stage.top >= headerRect.bottom - 1 &&
            stage.bottom <= reelRect.top + 1 && reelRect.bottom <= innerHeight + 1 &&
            stage.left >= 0 && stage.right <= innerWidth,
        };
      })).toEqual({
        noTopFrameTabs: true,
        headerWidthFits: true,
        compactHeader: true,
        dualArrowsFlankStage: true,
        singleRow: true,
        activeInView: true,
        visible: true,
      });
    };
    await check('E40');
    // 跨屏首尾切换不得先展示选中态，再用多帧动画穿越整条胶片。
    await page.getByTestId('present-tab-E1').evaluate(tab => {
      const observer = new MutationObserver(() => {
        if (tab.getAttribute('aria-pressed') !== 'true') return;
        const track = tab.parentElement!.getBoundingClientRect();
        const active = tab.getBoundingClientRect();
        tab.dataset.visibleOnSelection = String(active.left >= track.left - 2 && active.right <= track.right + 2);
        observer.disconnect();
      });
      observer.observe(tab, { attributes: true, attributeFilter: ['aria-pressed'] });
    });
    await page.getByTestId('present-next-btn').click();
    await check('E1');
    expect(await page.getByTestId('present-tab-E1').getAttribute('data-visible-on-selection')).toBe('true');
    await page.getByTestId('present-prev-btn').click();
    await check('E40');
    for (const width of [1440, 1181, 820, 320]) {
      await page.setViewportSize({ width, height: 812 });
      if (width === 1440) {
        expect(await page.getByTestId('present-board-heading').innerText()).toBe(board.title);
      }
      await check('E40');
    }
    // 320 px 时缩放入口在手机顶栏的切换面板内。
    await switcher.click();
    const sheet = page.getByTestId('present-mobile-sheet');
    await sheet.waitFor();
    expect(await switcher.getAttribute('aria-expanded')).toBe('true');
    await sheet.getByTestId('present-fit-toggle-btn').click();
    await sheet.getByRole('button', { name: '关闭', exact: true }).click();
    await sheet.waitFor({ state: 'hidden' });
    expect(await switcher.getAttribute('aria-expanded')).toBe('false');
    await expect.poll(() => page.locator('.db-present-stage-box').evaluate(box =>
      box.getBoundingClientRect().left >= 0 && box.getBoundingClientRect().height === 812)).toBe(true);
  }, { viewport: { width: 375, height: 812 } });
}, 30_000);

it('多行紧凑草稿触发安全间距校正后，拖拽第二排画框使用同一套校正坐标且绝不跳回旧坐标', async () => {
  const data = { ...workspace, designs: [], boards: undefined };
  let savedBoard = {
    id: 'BRD-SAFE2R',
    projectId,
    revision: 1,
    title: '紧凑双排安全净空拖拽一致性验证',
    author,
    visibility: 'team' as const,
    defaultLayout: 'grid' as const,
    deviceHint: '1280×800',
    createdAt: at,
    updatedAt: at,
    frames: [
      { id: 'f-row1', code: '01-top', file: '01.html', title: '第一排画框', x: 40, y: 256, width: 1280, height: 800, html: '<main>Row 1</main>' },
      { id: 'f-row2', code: '02-bot', file: '02.html', title: '第二排画框', x: 40, y: 1160, width: 1280, height: 800, html: '<main>Row 2</main>' },
    ],
  };
  const css = await layoutStyles(design('', data), [...draftHeaderStyles, 'web/src/pages/design-workspace/design-board.css']);
  await withDesignBrowser(() => data, async page => {
    await page.route('**/design/boards**', async route => {
      const req = route.request();
      if (req.method() === 'PUT') {
        const body = JSON.parse(req.postData() || '{}');
        savedBoard = { ...savedBoard, ...body, revision: savedBoard.revision + 1 };
        await route.fulfill({ json: { projectId, board: savedBoard } });
        return;
      }
      const list = { ...savedBoard, frames: savedBoard.frames.map(f => ({ ...f, html: '', htmlOmitted: true })) };
      await route.fulfill({
        json: {
          projectId,
          ...(new URL(req.url()).pathname.endsWith('/boards') ? { boards: [list] } : { board: savedBoard }),
        },
      });
    });
    await page.goto(browserDesignUrl({ board: savedBoard.id }));
    const row2Node = page.locator('.db-frame-node[data-frame-id="f-row2"]');
    await row2Node.waitFor();
    await applyFixtureStyles(page, css);

    // 静止渲染时第二排已被校正到安全 y = 256 + 800 + 256 = 1312
    await expect.poll(() => row2Node.evaluate(el => parseFloat((el as HTMLElement).style.top))).toBe(1312);

    // 按住第二排标题拖拽小幅移动：拖拽途中坐标基于 1312 平滑增加，绝不跳回 1160
    const handle = row2Node.locator('[data-frame-drag="f-row2"] .db-frame-title');
    const box = (await handle.boundingBox())!;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx, cy + 18, { steps: 3 });
    const midDragTop = await row2Node.evaluate(el => parseFloat((el as HTMLElement).style.top));
    expect(midDragTop).toBeGreaterThan(1312);
    await page.mouse.up();

    // 松手后保存的坐标与拖拽终点一致，且向上微调到安全距离内也保持在手放位置不弹回
    await expect.poll(() => savedBoard.frames.find(f => f.id === 'f-row2')?.y ?? 0).toBe(midDragTop);

    // 底栏缩放菜单向上展开后不被裁剪，鼠标可直接点击内部的「适应屏幕」按钮
    await page.getByTestId('board-zoom-menu-trigger').click();
    const fitBtn = page.getByTestId('board-fit-all-btn');
    await fitBtn.waitFor({ state: 'visible' });
    const popoverUncropped = await fitBtn.evaluate(btn => {
      const r = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return r.height >= 24 && Boolean(hit && (hit === btn || btn.contains(hit)));
    });
    expect(popoverUncropped).toBe(true);
    await fitBtn.click();
  }, { viewport: { width: 1440, height: 900 } });
}, 30_000);

it('查看历史版本不清空最新未读动态，结束待评审不清空已指派评审人，续版选 HTML 不误走草稿创建', async () => {
  const targetEntry: DesignEntry = {
    ...historyDraft,
    reviewRequested: true,
    reviewers: [author],
  };
  const data: DesignWorkspace = {
    ...historyWorkspace,
    viewer: { designs: { [historyDraft.id]: { version: 1 } }, briefs: {} },
    designs: [targetEntry],
  };
  await withDesignBrowser(() => data, async (page, commands, views) => {
    await page.route('**/design/artifacts/**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><body>Prototype</body></html>',
    }));
    await page.route('**/design/reviewers**', route => route.fulfill({ json: { projectId, reviewers: [author] } }));
    await page.route('**/design/boards**', route => route.fulfill({ json: { projectId, boards: [] } }));
    // 1. 打开历史 V1：仅记录 version: 1，不推进 feedbackAt / recordAt，且快捷条提示跳转待评审最新版而非误定旧版基线
    await page.goto(browserDesignUrl({ design: historyDraft.id, version: '1' }));
    await page.getByRole('heading', { name: boundTitle }).waitFor();
    await expect.poll(() => views.filter(v => v.kind === 'design' && v.version === 1).length, { timeout: 5_000 }).toBeGreaterThan(0);
    const v1Mark = views.find(v => v.kind === 'design' && v.version === 1) as Record<string, unknown>;
    expect(v1Mark.feedbackAt).toBeUndefined();
    expect(v1Mark.recordAt).toBeUndefined();
    expect(await page.getByTestId('quick-status-freeze-btn').count()).toBe(0);
    expect(await page.getByTestId('quick-status-jump-latest-btn').textContent()).toContain('查看待评审最新版 V2');

    // 2. 打开最新 V2：立即推进 feedbackAt 与 recordAt，且点击「结束待评审状态」发送 requested: false 而非清空 reviewerIds
    await page.goto(browserDesignUrl({ design: historyDraft.id }));
    await page.getByRole('heading', { name: boundTitle }).waitFor();
    await expect.poll(() => views.some(v => v.kind === 'design' && v.version === 2 && Boolean((v as Record<string, unknown>).recordAt)), { timeout: 5_000 }).toBe(true);
    await page.getByTestId('quick-status-clear-review-btn').click();
    await expect.poll(() => commands.some(c => c.type === 'design.review'), { timeout: 5_000 }).toBe(true);
    const clearCmd = commands.find(c => c.type === 'design.review') as Record<string, unknown>;
    expect(clearCmd.requested).toBe(false);
    expect(clearCmd.reviewerIds).toBeUndefined();

    // 3. 发布弹窗选择续版目标后若选入 .html 文件，保持正式包校验模式并禁用误发草稿
    await page.goto(browserDesignUrl({}));
    await page.getByRole('button', { name: '发布稿件' }).click();
    const dialog = page.getByTestId('design-upload-dialog');
    await dialog.waitFor();
    await dialog.locator('details.db-advanced-fold summary').click();
    await dialog.getByLabel('续版目标（默认新建）').selectOption(historyDraft.id);
    await dialog.getByTestId('upload-design-file-input').setInputFiles({
      name: 'quick.html',
      mimeType: 'text/html',
      buffer: Buffer.from('<!doctype html><html><head><title>Quick</title></head><body>Hi</body></html>'),
    });
    await dialog.getByPlaceholder('粘贴该正式稿件包对应的 40 位 Git Commit SHA').fill('a'.repeat(40));
    await expect.poll(() => dialog.getByTestId('submit-upload-design-btn').isDisabled()).toBe(true);
    expect(await dialog.textContent()).toContain('请换选单个含 design.json 的 .zip 稿件包');

    // 切回「新稿件」后，即使先前填过 Git SHA，选择 HTML 文件仍立即恢复一步发布可用状态
    await dialog.getByLabel('续版目标（默认新建）').selectOption('');
    await expect.poll(() => dialog.getByTestId('submit-upload-design-btn').isDisabled()).toBe(false);
    expect(await dialog.getByTestId('submit-upload-design-btn').textContent()).toContain('一步发布');
  }, { viewport: { width: 1280, height: 800 } });
}, 30_000);



it('画板拒绝混入当前导入批次的旧文件，保留已上线的画框并显示如何继续', async () => {
  const { toPortableDcHtml, buildBoardZipBytes, toJsonCanvasDocument } = await import('../../src/shared/design-board.js');
  const board = {
    id: 'BRD-E28B', projectId, revision: 3, title: '同屏协作', author,
    visibility: 'team', defaultLayout: 'row', deviceHint: '', createdAt: at, updatedAt: at,
    frames: [{ id: 'first', code: '1a', file: '1a.html', title: '已保存', x: 32, y: 40,
      width: 375, height: 660, html: '<main>来自同事的更新</main>' }],
  } as const;
  const current = { ...board, frames: [...board.frames] };
  const prior = { ...current, revision: 2, frames: [{ ...current.frames[0], html: '<main>旧稿</main>' }] };
  await withDesignBrowser(() => ({ ...workspace, boards: [current] }), async page => {
    const puts: typeof current[] = [];
    await page.route('**/design/boards**', route => {
      if (route.request().method() === 'PUT') puts.push(route.request().postDataJSON());
      return route.fulfill({ json: { projectId, boards: [current], board: current } });
    });
    await page.goto(browserDesignUrl({ board: board.id }));
    const upload = page.locator('[data-board-screen] input[type=file]').first();
    const extra = { name: 'extra.html', mimeType: 'text/html', buffer: Buffer.from('<main>另一份新增</main>') };
    const warning = page.getByRole('alert').filter({ hasText: '未导入' });
    for (const file of [
      { name: 'past.dc.html', mimeType: 'text/html', buffer: Buffer.from(toPortableDcHtml(prior)) },
      { name: 'past.zip', mimeType: 'application/zip', buffer: Buffer.from(buildBoardZipBytes(prior)) },
      { name: 'past.canvas', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(toJsonCanvasDocument(prior))) },
    ]) {
      await upload.setInputFiles([extra, file]);
      await warning.waitFor({ state: 'visible' });
      expect(await warning.innerText()).toContain('合并');
      await warning.getByRole('button', { name: '关闭' }).click();
    }
    expect(puts).toHaveLength(0);
    await upload.setInputFiles(extra);
    await expect.poll(() => puts.length).toBe(1);
    expect(puts[0].revision).toBe(3);
    expect(puts[0].frames).toHaveLength(2);
    expect(puts[0].frames[0].html).toBe(current.frames[0].html);
  }, { viewport: { width: 1280, height: 800 } });
});

function browserDesignUrl(params: Record<string, string> = {}) {
  return browserDesignOrigin + '/design?' + new URLSearchParams({ project: projectId, ...params });
}

async function checkCopiedBuildPrompt(page: Page, designId: string, targetVersion: number) {
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const expectedCommand = `/cds-build 帮我实现 ${designId} V${targetVersion}`;
  await expect.poll(async () => (await clipboard()).split(/\r?\n/u)).toContain(expectedCommand);
  const url = new URL((await clipboard()).match(/https?:\/\/[^\s<>)]+/u)?.[0] ?? 'about:blank');
  expect(url.origin).toBe(browserDesignOrigin);
  expect(url.pathname).toBe('/design');
  expect(Object.fromEntries(url.searchParams)).toEqual({ project: projectId, design: designId, version: String(targetVersion), tab: 'delivery' });
  return url.href;
}

async function copyBuildPromptFromDesignInfo(page: Page, designId: string, targetVersion: number) {
  const info = page.getByLabel('更多稿件操作', { exact: true });
  await info.click();
  const guide = page.locator('[data-design-panel="design-info"] .dw-skill-guide');
  const command = `/cds-build 帮我实现 ${designId} V${targetVersion}`;
  expect(await guide.locator('code').allTextContents()).toContain(command);
  await page.evaluate(() => navigator.clipboard.writeText('fixture clipboard reset'));
  await guide.getByRole('button', { name: `复制「${command}」`, exact: true }).click();
  const link = await checkCopiedBuildPrompt(page, designId, targetVersion);
  await info.click();
  return link;
}

const draftStyles = ['web/src/pages/engineering-planning/planning.css', 'web/src/pages/design-workspace/design-library-layout.css',
  'web/src/pages/design-workspace/design.css',
  'web/src/pages/design-workspace/design-v17-delivery.css'];
const draftHeaderStyles = [...draftStyles, 'web/src/pages/design-workspace/design-v18.css',
  'web/src/pages/design-workspace/design-v25.css', 'web/src/pages/design-workspace/design-v26-record.css'];
const acceptanceStyles = [...draftStyles, 'web/src/pages/design-workspace/design-v17-acceptance.css'];
const desktopSizes = [[1280, 800], [1024, 640], [853, 533]] as const;
const infoSizes = [...desktopSizes, [375, 812]] as const;
const longTitle = '帮助中心搜索：按产品线、文档类型和更新时间筛选结果';
const layoutDraft: DesignEntry = {
  ...bound,
  frozen: 2,
  versions: [first, second, { ...second, version: 3 }, { ...second, version: 4 }].map(version => ({
    ...version, spec: { tokens: { colors: { primary: '#d05710' } } },
  })),
  comments: ['按版号回看', '核对标题'].map((body, index) => ({
    id: `C-layout-${index}`, version: 4, screenId: 'overview', body, x: 0.3, y: 0.2, createdAt: at, author,
    closed: false, replies: [], reviews: [],
  })),
  feedback: [{
    id: 'FD-layout', version: 4, category: 'acceptance', title: '核对页头', body: '示例反馈', status: 'open',
    evidence: [], author, createdAt: at, replies: [], decisions: [],
  }],
  runs: [{
    id: 'RUN-layout', version: 2, pullRequest: 41, commit: 'd'.repeat(40), createdAt: at, verdict: 'failed',
    previewUrl: 'https://preview.fixture.invalid', issues: {},
    cells: [{ itemId: 'A-03', slot: 'desktop-light', status: 'failed', actual: '待检查页头' }],
  }],
};

const libraryFolder = '项目设置';
const otherFolder = '评审与交付';
const auxiliaryFramework = 'FW-library-other';
function libraryDraft(id: string, title: string, group: string, day: number, change: Partial<DesignVersion> = {}, review = true): DesignEntry {
  return {
    ...unbound, id: `DSN-fixture-library-${id}`, reviewRequested: review,
    ...(review ? { reviewers: [author] } : { pullRequest: 41 }),
    versions: [{ ...first, title, group, createdAt: '2026-10-01T00:00:00.000Z', ...change }, {
      ...first, version: 2, title, group, createdAt: `2026-11-${day}T00:00:00.000Z`, ...change,
    }],
  };
}
const libraryWorkspace: DesignWorkspace = {
  ...workspace,
  designs: [
    libraryDraft('target', '目标稿件', libraryFolder, 19),
    libraryDraft('framework', '另一套框架稿件', libraryFolder, 18, { framework: auxiliaryFramework }),
    libraryDraft('group', '另一文件夹稿件', otherFolder, 23),
    libraryDraft('status', '实现阶段稿件', libraryFolder, 20, {}, false),
    libraryDraft('tag', '其他分类稿件', libraryFolder, 21, { tags: ['另一个示例标签'] }),
    libraryDraft('old', '较早未绑定稿件', '归档资料', 17, { framework: undefined, frameworkVersion: undefined }),
  ],
  frameworks: [...workspace.frameworks, { ...workspace.frameworks[0], id: auxiliaryFramework }],
};
const awaitingBrief: DesignRequirement = {
  designKey: 'settings/start-workspace', planId: 'PLN-fixture-brief', planVersion: 3, proposalId: 'PRO-fixture-brief',
  title: '待出稿的示例需求', requirements: '核对首次进入设置的空状态。', sharedAt: at, owner: author,
};
const publishedBrief: DesignRequirement = { ...awaitingBrief, designKey: 'settings/already-published', title: '已经出稿的示例需求' };
const viewerBeforeChanges: DesignViewerState = { firstVisitAt: '2026-11-16T00:00:00.000Z', designs: {}, briefs: {} };
const requirementWorkspace: DesignWorkspace = {
  ...libraryWorkspace,
  designs: libraryWorkspace.designs.map((draft, index) => index === 0 ? { ...draft, designKey: publishedBrief.designKey } : draft),
  requirements: [awaitingBrief, publishedBrief],
  viewer: viewerBeforeChanges,
};

async function measureDraftHeader(page: Page, title: string) {
  const header = page.locator('.dw-head--draft');
  const heading = header.getByRole('heading', { name: title, exact: true });
  const tabs = header.getByRole('navigation', { name: '稿件标签' });
  const controls = {
    heading,
    status: header.locator('.dw-status'),
    version: header.getByRole('combobox', { name: '稿件版本' }),
    screen: header.getByRole('button', { name: '大屏', exact: true }),
    information: header.getByLabel('更多稿件操作', { exact: true }),
  };
  async function box(name: string, locator: typeof heading) {
    const rect = await locator.boundingBox({ timeout: 900 });
    if (!rect) throw new Error(`稿件页头缺少可见控件 ${name}，宽度 ${page.viewportSize()?.width}`);
    return rect;
  }
  const [head, status, version, screen, information] = await Promise.all(
    Object.entries(controls).map(([name, locator]) => box(name, locator)),
  );
  const titleGroup = [head, status];
  const actionGroup = [version, screen, information];
  const headerBox = await box('页头', header);
  const tabsBox = await box('页签', tabs);
  const metrics = await header.evaluate(element => {
    const titleElement = element.querySelector('h1')!;
    const statusElement = element.querySelector('.dw-status')!;
    const tabsElement = element.querySelector<HTMLElement>('nav[aria-label="稿件标签"]')!;
    const versions = element.querySelector<HTMLSelectElement>('select[aria-label="稿件版本"]')!;
    const versionStyle = getComputedStyle(versions);
    const textMeter = document.createElement('canvas').getContext('2d')!;
    textMeter.font = `${versionStyle.fontWeight} ${versionStyle.fontSize} ${versionStyle.fontFamily}`;
    const labelWidth = Math.ceil(textMeter.measureText(versions.selectedOptions[0].textContent!.trim()).width);
    const versionTextWidth = Math.floor(versions.clientWidth - parseFloat(versionStyle.paddingLeft)
      - parseFloat(versionStyle.paddingRight) - 20);
    const titleStyle = getComputedStyle(titleElement);
    const textLines = (node: Element) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => rect.top)).size;
    };
    const nestedOverflow = [element, ...element.querySelectorAll<HTMLElement>('*')].flatMap(child => {
      if (!(child instanceof HTMLElement) || child === titleElement || titleElement.contains(child)
        || tabsElement.contains(child) || child.clientWidth <= 0 || child.scrollWidth <= child.clientWidth + 1) return [];
      const closed = child.closest('details:not([open])');
      if (closed && closed !== child && !closed.querySelector(':scope > summary')?.contains(child)) return [];
      return [child.getAttribute('aria-label') || child.className || child.tagName];
    });
    return {
      width: innerWidth, height: innerHeight, touchPoints: navigator.maxTouchPoints, documentWidth: document.documentElement.scrollWidth,
      nestedOverflow, titleMeasured: titleElement.scrollWidth, titleAvailable: titleElement.clientWidth,
      titleTooltip: titleElement.getAttribute('title'), titleEllipsis: titleStyle.textOverflow,
      titleLines: textLines(titleElement), statusLines: textLines(statusElement),
      tabOverflow: tabsElement.scrollWidth - tabsElement.clientWidth, tabOverflowMode: getComputedStyle(tabsElement).overflowX,
      labelWidth, versionTextWidth,
    };
  });
  return { ...metrics, headerBox, tabsBox, titleGroup, actionGroup, information };
}

function shareRow(boxes: Awaited<ReturnType<typeof measureDraftHeader>>['titleGroup']) {
  return Math.max(...boxes.map(box => box.y)) < Math.min(...boxes.map(box => box.y + box.height));
}

function checkDraftBounds(metrics: Awaited<ReturnType<typeof measureDraftHeader>>, viewportWidth: number) {
  expect.soft(metrics.width, '设备 CSS 视口宽度').toBe(viewportWidth);
  expect.soft(metrics.documentWidth, `${viewportWidth}px 整页横向溢出`).toBeLessThanOrEqual(viewportWidth + 1);
  expect.soft(metrics.headerBox.y + metrics.headerBox.height, `${viewportWidth}px 页头出现在首屏`).toBeLessThanOrEqual(metrics.height);
  expect.soft(metrics.nestedOverflow, `${viewportWidth}px 页头局部横向溢出`).toEqual([]);
  expect.soft(metrics.titleLines, `${viewportWidth}px 标题文字行数`).toBe(1);
  expect.soft(metrics.statusLines, `${viewportWidth}px 状态文字行数`).toBe(1);
  expect.soft(metrics.versionTextWidth, `${viewportWidth}px 完整显示版本和实施基线`).toBeGreaterThanOrEqual(metrics.labelWidth);
  const left = Math.max(0, metrics.headerBox.x);
  const right = Math.min(metrics.width, metrics.headerBox.x + metrics.headerBox.width);
  for (const [index, box] of [...metrics.titleGroup, ...metrics.actionGroup, metrics.tabsBox].entries()) {
    expect.soft(box.x, `${viewportWidth}px 控件 ${index + 1} 的左边缘`).toBeGreaterThanOrEqual(left - 1);
    expect.soft(box.x + box.width, `${viewportWidth}px 控件 ${index + 1} 的右边缘`).toBeLessThanOrEqual(right + 1);
  }
}

async function measureDraftInfo(popover: Locator) {
  return popover.evaluate(panel => {
    panel.scrollLeft = 0;
    const panelLeft = panel.getBoundingClientRect().left + panel.clientLeft;
    const panelRight = panelLeft + panel.clientWidth;
    const outside = (rect: DOMRect, left = panelLeft, right = panelRight) =>
      rect.width > 0 && (rect.left < left - 1 || rect.right > right + 1);
    function textRects(element: Element, omitted?: Element) {
      const boxes: DOMRect[] = [];
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent?.trim() || omitted?.contains(node)) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        boxes.push(...Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0));
      }
      return boxes;
    }
    const clippedGroups = [...panel.querySelectorAll('dl > dt, dl > dd')].flatMap(group => {
      const boxes = [group, ...group.querySelectorAll('*')].flatMap(element => Array.from(element.getClientRects()));
      if (![...boxes, ...textRects(group)].some(rect => outside(rect))) return [];
      return [group.tagName === 'DT' ? group.textContent?.trim() : group.previousElementSibling?.textContent?.trim()];
    });
    function measureLabel(button: HTMLButtonElement) {
      const rect = button.getBoundingClientRect();
      const label = textRects(button);
      const left = Math.max(panelLeft, rect.left + button.clientLeft);
      const right = Math.min(panelRight, rect.left + button.clientLeft + button.clientWidth);
      return {
        width: rect.width,
        lines: new Set(label.map(box => box.top)).size,
        visible: !outside(rect) && label.length > 0 && label.every(box => !outside(box, left, right)),
        centerOffset: Math.abs((Math.min(...label.map(box => box.left)) + Math.max(...label.map(box => box.right))) / 2 - (rect.left + rect.right) / 2),
      };
    }
    const freeze = panel.querySelector<HTMLButtonElement>('footer button[data-action="freeze"]');
    const revoke = panel.querySelector<HTMLButtonElement>('footer button[data-action="unfreeze"]');
    return {
      width: panel.clientWidth, scrollWidth: panel.scrollWidth, clippedGroups,
      freeze: freeze && {
        ...measureLabel(freeze),
        lineGap: freeze.getBoundingClientRect().top - panel.querySelector('dl')!.getBoundingClientRect().bottom,
      },
      revoke: revoke && { ...measureLabel(revoke), footerWidth: revoke.closest('footer')!.getBoundingClientRect().width },
    };
  });
}

function checkDraftInfoBounds(metrics: Awaited<ReturnType<typeof measureDraftInfo>>, width: number) {
  expect.soft(metrics.scrollWidth, `${width}px 稿件信息弹层内部横向溢出`).toBeLessThanOrEqual(metrics.width + 1);
  expect.soft(metrics.clippedGroups, `${width}px 稿件信息各组的内容均在弹层内`).toEqual([]);
}

describe('工程规划与设计 V2 前端回归', () => {
  it('打开原计划可查看调整前的目标与步骤顺序，当前进度保持原样', () => {
    const plan = { ...board.plans[0], summary: '本轮仅核对新证据', version: 5 };
    const data: PlanningBoard = { ...board, plans: [plan], events: [
      { id: 'event-1', type: 'updated', entity: 'plan', entityId: plan.id, projectId, at,
        actor: { kind: 'human', label: '项目成员', id: 'viewer' }, note: '先看新一轮',
        previousPlan: { title: '初版计划', summary: '复查所有证据', version: 4, stepOrder: [plan.steps[0].id] } },
    ] };
    const html = render(() => createElement(PlanDetails, { plan, board: data, write: true,
      actionsDisabled: false, onSelect: vi.fn(), onAction: vi.fn() }), '/engineering-planning');
    expect(html).toContain('本轮仅核对新证据');
    expect(html).toContain('修订计划');
    expect(html).toContain('查看调整前的计划 · V4');
    expect(html).toMatch(/初版计划.*复查所有证据.*核对页面尺寸/s);
  });

  it('A-30 桌面状态筛选标签与工具同排，窄屏组合筛选可读', async () => {
    const markup = design('&status=attention', libraryWorkspace);
    await withLayout(markup, [...draftStyles, 'web/src/pages/design-workspace/design-skills.css'], async page => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const status = page.getByRole('combobox', { name: '状态', exact: true });
      const chip = page.getByRole('button', { name: /^清除 等[你我]处理$/u });
      expect(shareRow([(await status.boundingBox())!, (await chip.boundingBox())!])).toBe(true);
    });
    const combined = design(`&${new URLSearchParams({ status: 'review', tag, framework: frameworkId })}`, libraryWorkspace);
    await withLayout(combined, draftStyles, async page => {
      await page.setViewportSize({ width: 375, height: 812 });
      expect(await page.getByRole('button', { name: /^清除/ }).count()).toBe(3);
      expect((await measureDesignPage(page)).content).toBeLessThanOrEqual(375);
    });
  }, 15_000);

  it('设计库同时展示画板和稿件时，模块筛选不挤掉新建与发布入口', async () => {
    const scope = { systemId: 'fixture-console', moduleId: 'settings' };
    const data: DesignWorkspace = {
      ...libraryWorkspace,
      systems: [{ id: scope.systemId, name: '示例控制台', modules: [{ id: scope.moduleId, name: libraryFolder }] }],
      designs: libraryWorkspace.designs.map(draft => ({ ...draft, scope })),
      boards: [{ id: 'BRD-F00D', projectId, title: '入口方案', scope, author, visibility: 'team',
        defaultLayout: 'row', deviceHint: '', frames: [], createdAt: at, updatedAt: at }],
    };
    const query = { system: scope.systemId, module: scope.moduleId };
    const css = await layoutStyles(design('&' + new URLSearchParams(query), data),
      [...draftHeaderStyles, 'web/src/pages/design-workspace/design-board.css', 'web/src/pages/design-workspace/design-skills.css']);
    await withDesignBrowser(() => data, async page => {
      await page.goto(browserDesignUrl(query));
      await page.getByTestId('filter-kind-board').waitFor();
      await applyFixtureStyles(page, css);
      const bar = page.locator('.dw-library-bar');
      const create = bar.getByTestId('open-new-board-btn');
      const publish = bar.getByRole('button', { name: '发布稿件', exact: true });
      for (const width of [320, 375, 1240, 1366, 1600, 1280]) {
        await page.setViewportSize({ width, height: 812 });
        const bounds = await bar.evaluate(header => {
          const box = header.getBoundingClientRect();
          const controls = Array.from(header.querySelectorAll('button, input, select, summary'));
          return {
            overflow: header.scrollWidth - header.clientWidth,
            hidden: controls.filter(control => {
              const rect = control.getBoundingClientRect();
              return rect.left < box.left - 1 || rect.right > box.right + 1
                || !control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            }).map(el => el.getAttribute('aria-label') || el.textContent),
          };
        });
        expect(bounds, width + 'px 工具应完整可见且能点击').toEqual({ overflow: 0, hidden: [] });
        if (width === 1600) {
          expect(shareRow([(await bar.locator('h1').boundingBox())!, (await publish.boundingBox())!])).toBe(true);
        }
      }
      await bar.getByRole('combobox', { name: '状态', exact: true }).selectOption('review');
      await bar.getByRole('button', { name: /^清除/ }).waitFor();
      await create.click();
      await page.getByTestId('new-board-dialog').waitFor();
      await page.keyboard.press('Escape');
      await page.getByTestId('new-board-dialog').waitFor({ state: 'hidden' });
      await publish.click();
      await page.getByRole('dialog', { name: '发布设计稿件' }).waitFor();
    }, { reducedMotion: 'reduce' });
  }, 30_000);

  it('库页搜索、筛选和动作在同排时保持对齐', async () => {
    await withLayout(design('', libraryWorkspace), [...draftStyles, 'web/src/pages/design-workspace/design-skills.css'], async page => {
      await page.getByRole('combobox', { name: '状态', exact: true }).waitFor();
      for (const width of [1280, 1024, 853]) {
        await page.setViewportSize({ width, height: 800 });
        const measurement = await measureDesignPage(page);
        const controls = await page.locator('.dw-library-bar .dw-tools > :is(label, select, button), .dw-library-bar .dw-tools > details > summary')
          .evaluateAll(elements => elements.map(element => ({
            control: element.getAttribute('aria-label') ?? element.tagName,
            box: [element.getBoundingClientRect().top, element.getBoundingClientRect().height],
          })));
        const evidence = `${width}px 同排控件 ${JSON.stringify(controls)}`;
        expect(measurement.headerAlignment, evidence).not.toBeNull();
        expect(measurement.headerAlignment!, evidence).toBeLessThanOrEqual(1);
      }
    });
  }, 15_000);

  it('框架卡会检查内层裁字，允许明确的标题省略和状态折行', async () => {
    const page = await fixturePage();
    try {
      await page.setContent(`<style>
        .dw-framework-card { display: block; width: 220px; overflow: hidden; text-align: start; }
        .title { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .meta { display: block; width: 66px; overflow: hidden; white-space: nowrap; }
        .wrapped .meta { white-space: normal; }
      </style><main><button class="dw-framework-card">
        <span>预览</span><strong class="title">${'框架长名称'.repeat(15)}</strong>
        <span class="meta"><em>4 份稿件 · 2 份可升级</em></span>
      </button></main>`);
      const clipped = await measureDesignPage(page);
      await page.locator('.dw-framework-card').evaluate(card => card.classList.add('wrapped'));
      const wrapped = await measureDesignPage(page);
      expect(wrapped.clippedControls).toBe(0);
      expect.soft(clipped.clippedControls).toBe(1);
      expect.soft(designLayoutIssues(clipped, wrapped)).toContain('1 个可见控件文字被裁切');
      expect.soft(compareDesignObservations(wrapped, clipped, 0.4)['V-03']?.status).toBe('failed');
    } finally {
      await page.close();
    }
  }, 10_000);

  it('记录页桌面搜索与筛选同排，窄屏保留状态文字', async () => {
    const labels = ['待接手', '待确认', '退回重做', '完结'];
    const states = ['raised', 'review', 'returned', 'done'] as const;
    const draft = { ...historyDraft, comments: [], feedback: states.map(stage => ({
      ...currentFeedback, stage, id: 'FDB-fixture-record-' + stage,
    })) };
    const address = `&design=${draft.id}&version=2&tab=log&log=versions`;
    await withLayout(design(address, { ...historyWorkspace, designs: [draft] }), draftHeaderStyles, async page => {
      const toolbar = page.locator('.dr-top .dr-tools');
      const tokens = toolbar.getByRole('group', { name: '按话题现在的状态筛' });
      for (const width of [1280, 1000, 900, 768, 375, 320]) {
        await page.setViewportSize({ width, height: 812 });
        const narrow = width < 900;
        expect.soft(await toolbar.evaluate(node => getComputedStyle(node).flexWrap), `${width}px 工具条`).toBe(narrow ? 'wrap' : 'nowrap');
        expect.soft(await tokens.evaluate(node => getComputedStyle(node).flexWrap), `${width}px 筛选组`).toBe(narrow ? 'wrap' : 'nowrap');
        expect.soft(await tokens.locator('button span').allInnerTexts()).toEqual(labels);
        for (const label of labels) expect.soft(await tokens.getByText(label, { exact: true }).isVisible()).toBe(true);
        const search = (await toolbar.getByRole('searchbox').boundingBox())!;
        const status = (await tokens.boundingBox())!;
        expect.soft(status.x + status.width, `${width}px 筛选组完整可见`).toBeLessThanOrEqual(width);
        if (!narrow) {
          expect.soft(Math.abs(search.y - status.y), `${width}px 搜索与状态同排`).toBeLessThanOrEqual(1);
        }
      }
      await tokens.evaluate(node => { node.style.maxWidth = '180px'; });
      expect((await tokens.boundingBox())!.height, '筛选区受限时状态按钮可以折行').toBeGreaterThan(32);
    });

    const empty = { ...draft, feedback: [] };
    await withLayout(design(address, { ...historyWorkspace, designs: [empty] }), draftHeaderStyles, async page => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const toolbar = page.locator('.dr-top .dr-tools');
      const search = (await toolbar.getByRole('searchbox').boundingBox())!;
      expect((await toolbar.boundingBox())!.height).toBeLessThanOrEqual(search.height + 1);
      expect(await toolbar.locator('.dr-tokens').evaluate(node => node.getBoundingClientRect().width)).toBe(0);
    });
  }, 15_000);

  it('弹窗打开后只测活动滚动区域，并检测弹窗内部的额外滚动', async () => {
    const page = await fixturePage();
    try {
      await page.setViewportSize({ width: 853, height: 533 });
      await page.setContent(`<style>.scroll { height: 100px; overflow-y: auto; } .long { height: 250px; }</style>
        <body data-scroll-locked="1">
          <main aria-hidden="true"><div class="scroll"><div class="long"></div></div>
            <aside class="scroll"><div class="long"></div></aside></main>
          <section class="scroll" role="dialog"><div class="long" id="extra"></div></section>
        </body>`);
      expect((await measureDesignPage(page)).vertical).toBe(1);
      await page.locator('#extra').evaluate(element => {
        element.className = 'scroll';
        (element as HTMLElement).style.height = '150px';
        element.innerHTML = '<div class="long"></div>';
      });
      expect((await measureDesignPage(page)).vertical).toBe(2);
    } finally {
      await page.close();
    }
  }, 10_000);

  it('旧 CLI 深链和用技能深链都可打开六环节指引，普通地址保持折叠', () => {
    function skillDrawer(html: string): string {
      return html.match(/<details\b[^>]*>\s*<summary\b[^>]*data-action="design-skills"[^>]*>[\s\S]*?<\/details>/)?.[0] ?? '';
    }
    const ordinary = skillDrawer(design());
    expect(ordinary).toContain('怎么做？');
    expect(ordinary).not.toMatch(/^<details\b[^>]*\sopen(?:=|[\s>])/);
    for (const panel of ['cli', 'skills']) {
      const shared = skillDrawer(design('&panel=' + panel));
      expect(shared).toContain('用 /cds 走完整个开发流程');
      expect(shared).toContain('接入 Agent');
      expect(shared).toMatch(/^<details\b[^>]*\sopen(?:=|[\s>])/);
    }
  });

  it('用技能按当前选中项目打开实施接入，设计阶段仍走发布授权', async () => {
    const selectedProject = 'fixture-other-design';
    await withDesignBrowser(() => workspace, async page => {
      await page.route(url => url.pathname === '/api/projects', route => route.fulfill({ json: { projects: [
        { id: projectId, name: '虚拟工程项目' }, { id: selectedProject, name: '切换后的项目' },
      ] } }));
      await page.route(url => url.pathname === `/api/projects/${selectedProject}/design`, route =>
        route.fulfill({ json: { ...workspace, projectId: selectedProject, designs: [] } }));
      await page.context().route('**/api/agent/setup.md?*', route => route.fulfill({
        contentType: 'text/markdown; charset=utf-8', body: '# CDS 智能体接入',
      }));
      await page.goto(browserDesignUrl());
      await page.getByRole('combobox', { name: '设计项目' }).selectOption(selectedProject);
      await page.waitForURL(url => url.searchParams.get('project') === selectedProject);
      await page.evaluate(() => {
        window.addEventListener('cds:open-agent-access', event => {
          document.documentElement.dataset.fixtureAgentAccess = (event as CustomEvent).detail?.contextId;
        });
      });
      await page.getByText('怎么做？', { exact: true }).click();
      const guide = page.locator('[data-design-panel="cli"] .dw-skill-guide');
      const stages = guide.getByRole('list', { name: '开发流程' });
      await stages.getByRole('button', { name: /^设计/ }).click();
      await guide.getByRole('button', { name: '接入 Agent', exact: true }).click();
      expect(await page.locator('html').getAttribute('data-fixture-agent-access')).toBe('design-publish');
      await page.evaluate(() => { delete document.documentElement.dataset.fixtureAgentAccess; });

      await stages.getByRole('button', { name: /^实现/ }).click();
      const footer = guide.locator('footer');
      expect(await footer.getByText('接入 Agent', { exact: true }).count()).toBe(1);
      const link = footer.getByRole('link', { name: '接入 Agent', exact: true });
      const expected = `/api/agent/setup.md?target=existing&project=${selectedProject}&skills=cds-build`;
      expect(await link.getAttribute('href', { timeout: 2000 })).toBe(expected);
      const [guidePage] = await Promise.all([page.waitForEvent('popup'), link.click()]);
      await guidePage.waitForURL(browserDesignOrigin + expected);
      expect(await guidePage.locator('body').innerText()).toContain('CDS 智能体接入');
      expect(await page.locator('html').getAttribute('data-fixture-agent-access')).toBeNull();
    }, { reducedMotion: 'reduce' });
  }, 25_000);

  it('无法确定设计项目时给出下一步，并可从下拉框选中可访问项目', async () => {
    await withDesignBrowser(() => workspace, async page => {
      await page.goto(browserDesignUrl({ project: 'fixture-unavailable', panel: 'skills' }));
      await page.getByText('请先在页头选择设计项目，再打开「怎么做？」接入实施智能体。', { exact: true }).waitFor({ timeout: 2000 });
      expect(await page.getByText('怎么做？', { exact: true }).count()).toBe(0);
      const picker = page.getByRole('combobox', { name: '设计项目' });
      expect(await picker.inputValue()).toBe('');
      await picker.selectOption(projectId);
      await page.getByText('怎么做？', { exact: true }).waitFor();

      await page.route(url => url.pathname === '/api/projects', route => route.fulfill({ json: { projects: [] } }));
      await page.reload();
      await page.getByText(/请项目负责人授予访问权限后/).waitFor();
      expect(await picker.count()).toBe(0);
      expect(await page.getByText('怎么做？', { exact: true }).count()).toBe(0);
    }, { reducedMotion: 'reduce' });
  }, 20_000);

  it('设计深链与项目选择器并行读取，但等待选择器确认范围后才显示稿件', async () => {
    await withDesignBrowser(() => workspace, async page => {
      let finishPicker!: () => void;
      const gate = new Promise<void>(resolve => { finishPicker = resolve; });
      await page.route(url => url.pathname === '/api/projects' && url.searchParams.get('view') === 'workspace-picker', async route => {
        await gate;
        await route.fulfill({ json: { projects: [{ id: projectId, name: '虚拟工程项目' }] } });
      });
      try {
        const prioritized = page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${projectId}/design`);
        await page.goto(browserDesignUrl(), { waitUntil: 'domcontentloaded' });
        expect((await prioritized).ok()).toBe(true);
        expect(await page.getByRole('textbox', { name: '搜索稿件' }).count()).toBe(0);
      } finally { finishPicker(); }
      await page.getByRole('textbox', { name: '搜索稿件' }).waitFor();
    }, { reducedMotion: 'reduce' });
  }, 15_000);

  it('先显示可操作的稿件，保留同一基线的核对结果并在基线变更后重查', async () => {
    const detail = { ...workspace, designs: workspace.designs.map(row => ({ ...row, controlDetailsDeferred: true as const,
      control: { state: 'idle' as const, events: [] } })) };
    await withDesignBrowser(() => detail, async (page, commands) => {
      let finishFirst!: () => void;
      let finishNewVersion!: () => void;
      const firstGate = new Promise<void>(resolve => { finishFirst = resolve; });
      const versionGate = new Promise<void>(resolve => { finishNewVersion = resolve; });
      let reads = 0;
      await page.route(url => url.pathname === `/api/projects/${projectId}/design` && url.searchParams.get('view') === 'control', async route => {
        const read = ++reads;
        if (read === 2) return route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
        await (read === 1 ? firstGate : versionGate);
        await route.fulfill({ json: { items: [], activity: [], shipping: { acceptance: 'passed', mergeState: 'merged', live: { done: read === 1 } } } });
      });
      try {
        await page.goto(browserDesignUrl({ design: detail.designs[0].id }), { waitUntil: 'domcontentloaded' });
        await page.getByText('正在核对上线状态', { exact: true }).waitFor();
        await page.getByRole('button', { name: '验收', exact: true }).waitFor();
        finishFirst();
        const control = page.getByRole('button', { name: /现在没人在做/ });
        await control.getByText('已上线', { exact: true }).waitFor();
        await control.click();
        const panel = page.getByRole('dialog', { name: '现在谁在做', exact: true });
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await panel.getByText('上线状态刷新失败', { exact: false }).waitFor();
        expect(await control.getByText('已上线', { exact: true }).isVisible()).toBe(true);
        await control.click();
        await page.getByLabel('更多稿件操作', { exact: true }).click();
        await page.getByRole('button', { name: '撤销定稿', exact: true }).click();
        await page.getByRole('button', { name: '确认撤销定稿', exact: true }).click();
        await expect.poll(() => commands[0]?.type).toBe('design.unfreeze');
        await control.getByText('正在核对上线状态', { exact: true }).waitFor();
        expect(await control.getByText('已上线', { exact: true }).count()).toBe(0);
        finishNewVersion();
        await control.getByText('没上线', { exact: true }).waitFor();
      } finally { finishFirst(); finishNewVersion(); }
    }, { reducedMotion: 'reduce' });
  }, 15_000);

  it('A-19 首页范围行进入项目框架，稿件卡保留绑定版本和可升级状态', async () => {
    const html = design();
    expect(text(html)).toContain(frameworkId);
    const cards = Array.from(html.matchAll(/<article\b[^>]*class="[^"]*\bdw-design-card\b[^"]*"[^>]*>([\s\S]*?)<\/article>/g), match => text(match[1]));
    const boundCard = cards.find(card => card.includes(boundTitle));
    expect(boundCard).toContain(frameworkId);
    expect(boundCard).toMatch(/(?:V|v)1\b/);
    expect(boundCard).toMatch(/可升级|落后|有新版本/);
    expect(cards.find(card => card.includes(unboundTitle))).toContain('未绑定框架');
    await withDesignBrowser(() => workspace, async page => {
      await page.goto(browserDesignUrl());
      const frameworks = page.locator('.dw-library-bar').getByRole('button', { name: '框架 1', exact: true });
      await frameworks.waitFor();
      expect(await page.getByRole('region', { name: '本项目框架' }).count()).toBe(0);
      await frameworks.click();
      const drawer = page.getByRole('dialog', { name: '框架', exact: true });
      await drawer.locator('.dw-fwc').first().waitFor({ state: 'visible' });
      expect(await drawer.locator('.dw-fwc').count()).toBe(1);
      expect(await drawer.locator('.dw-fwc-meta em').innerText()).toBe('2 份稿件 · 1 份可升级');
      await drawer.getByRole('button', { name: '打开框架页' }).click();
      await page.waitForURL(url => url.searchParams.get('view') === 'frameworks');
      const card = page.locator('.dw-framework-card');
      // The URL updates before the deferred framework panel finishes loading.
      await card.first().waitFor({ state: 'visible' });
      expect(await card.count()).toBe(1);
      expect(await card.innerText()).toContain(frameworkTitle);
      expect(await card.locator('.dw-fwc-meta em').innerText()).toBe('2 份稿件 · 1 份可升级');
    });
    const scope = { systemId: 'fixture-console', moduleId: 'settings' };
    const module = design(`&system=${scope.systemId}&module=${scope.moduleId}`, {
      ...workspace, designs: [{ ...bound, scope }], systems: [{ id: scope.systemId, name: '示例控制台',
        modules: [{ id: scope.moduleId, name: libraryFolder, framework: frameworkId }] }],
    });
    expect(module).toContain('aria-label="适用框架"');
    expect(visibleText(module)).toContain(frameworkTitle);
  }, 20_000);

  it('A-29 V3 设计库默认一次性平铺全部最新更新（无文件夹折叠），卡片等高对齐且提醒以图标徽章展示，375px 不横向溢出', async () => {
    const withoutPending = {
      ...libraryWorkspace,
      designs: libraryWorkspace.designs.map((draft, idx) =>
        idx === 0
          ? {
              ...draft,
              reviewRequested: false,
              control: {
                state: 'waiting' as const,
                text: '等 实现智能体 收到。已等 2 小时',
                needsAttention: false,
                events: [],
                control: {
                  id: 'CTL-fixture-wait',
                  holder: { id: 'agent:impl', label: '实现智能体', kind: 'impl-agent' as const },
                  from: author,
                  givenAt: '2026-11-10T00:00:00Z',
                  note: '按定稿实施',
                },
              },
              versions: draft.versions.map(v => ({
                ...v,
                tags: ['设计', '记录', '交接'],
                note: '来源 board:BRD-7E05',
              })),
            }
          : { ...draft, reviewRequested: false, versions: draft.versions.map(v => ({ ...v, tags: [] })) },
      ),
    };
    const empty = { ...withoutPending, designs: [], frameworks: [], requirements: [] };
    expect(visibleText(design('', empty))).toContain('此项目还没有稿件');
    await withLayout(design('', withoutPending), [...draftStyles, 'web/src/pages/design-workspace/design-board.css'], async page => {
      expect(await page.getByTestId('section-attention').count()).toBe(0);
      expect(await page.locator('.dw-folder').count(), '默认全部视图不再用文件夹把稿件折叠藏起').toBe(0);
      const flatAll = page.getByTestId('section-all-flat');
      const frameworks = page.locator('.dw-library-bar').getByRole('button', { name: '框架 2', exact: true });
      expect.soft(await page.locator('.dw-side').count(), '库不再占用旧版左侧范围栏').toBe(0);
      expect.soft(await flatAll.locator('.dw-card-title').allTextContents(), '默认一次性平铺展示全部 6 份稿件并严格按最新时间倒序').toEqual([
        '另一文件夹稿件', '其他分类稿件', '实现阶段稿件', '目标稿件', '另一套框架稿件', '较早未绑定稿件',
      ]);
      expect(await flatAll.locator('[data-surface-card^="design:"]').count()).toBe(6);
      // 交接等待提醒与多标签均以图标微徽章展示，不撑出额外第三行，同行卡片严格等高
      expect(await page.getByTestId(`design-ctl-cue-${withoutPending.designs[0]!.id}`).getAttribute('aria-label')).toBe('等对方收到');
      expect(await page.getByTestId(`design-tag-cue-${withoutPending.designs[0]!.id}`).innerText()).toContain('3');
      const mobileHeights = await flatAll.locator('.dw-design-card').evaluateAll(nodes =>
        nodes.map(node => Math.round(node.getBoundingClientRect().height)),
      );
      expect(Math.max(...mobileHeights) - Math.min(...mobileHeights), '375px 移动端含提醒与多标签卡片与普通卡片高度严格一致').toBeLessThanOrEqual(1);
      const rects = await Promise.all([frameworks, flatAll].map(area => area.boundingBox({ timeout: 900 }).catch(() => null)));
      expect.soft(rects.every(Boolean), '范围入口与全部最新更新流均可见').toBe(true);
      if (rects.every(box => box !== null)) {
        for (let i = 1; i < rects.length; i++) expect.soft(rects[i - 1].y).toBeLessThan(rects[i].y);
      }

      const overflow = await page.evaluate(() => ({
        viewport: innerWidth,
        root: document.documentElement.scrollWidth,
        layout: [...document.querySelectorAll<HTMLElement>('.dw-library, .dw-library-bar')]
          .filter(element => element.scrollWidth > element.clientWidth + 1).map(element => element.className),
        cardFacts: [...document.querySelectorAll<HTMLElement>('.dw-design-card footer > div > *')].flatMap(element => {
          if (!element.getClientRects().length) return [];
          const footer = element.closest('footer')!.getBoundingClientRect();
          const box = element.getBoundingClientRect();
          return box.left < footer.left - 1 || box.right > footer.right + 1 ? [element.textContent?.trim()] : [];
        }),
      }));
      expect(overflow.viewport).toBe(375);
      expect(overflow.root).toBeLessThanOrEqual(376);
      expect(overflow.layout, '设计库及筛选栏不能藏有横向溢出').toEqual([]);
      expect(overflow.cardFacts, '稿件卡片底部信息（含文件夹微徽章、提醒图标与更新时间）没有被裁切').toEqual([]);

      await page.setViewportSize({ width: 1280, height: 800 });
      const desktopHeights = await flatAll.locator('.dw-design-card').evaluateAll(nodes =>
        nodes.map(node => Math.round(node.getBoundingClientRect().height)),
      );
      expect(Math.max(...desktopHeights) - Math.min(...desktopHeights), '1280px 桌面端同行卡片高度严格一致（消除一高一低）').toBeLessThanOrEqual(1);
    }, { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });

    // 显式切到 ?view=folders 文件夹视图时展示全部 3 个具名文件夹卡片
    const foldersHtml = design('&view=folders', withoutPending);
    for (const group of [libraryFolder, otherFolder, '归档资料']) {
      expect.soft(foldersHtml).toContain(`data-testid="folder-card-${group}"`);
    }
  }, 15_000);

  it('A-29/A-32 设计库优先展示待处理事项，下方一次性平铺其余最新更新，未出稿需求归到同模块文件夹且不重复列稿', async () => {
    const failedTitle = '实施基线验收未通过的合成稿';
    const failedDraft: DesignEntry = { ...layoutDraft, id: 'DSN-fixture-failed-baseline', pullRequest: 41,
      versions: layoutDraft.versions.map(version => ({ ...version, title: failedTitle })) };
    const input = { ...requirementWorkspace, requirements: [{ ...awaitingBrief, assignee: author }, publishedBrief], designs: [
      ...requirementWorkspace.designs.map((draft, index) => ({ ...draft, reviewRequested: index === 0 })), failedDraft,
    ] };
    await withDesignBrowser(() => input, async (page, _commands, views) => {
      await page.goto(browserDesignUrl());
      const firstSection = page.locator('.dw-library > section').first();
      const pending = firstSection.getByRole('link', { name: new RegExp(awaitingBrief.title) });
      const flatAll = page.getByTestId('section-all-flat');
      await flatAll.waitFor();
      expect.soft(await firstSection.getByRole('heading').innerText()).toMatch(/^等你处理(?:\s|$)/);
      expect.soft(await firstSection.innerText()).toContain('目标稿件');
      expect.soft(await pending.count(), '可发布的设计方从第一节直接进待出稿需求').toBe(1);
      if (await pending.count() === 1) {
        const href = new URL((await pending.getAttribute('href'))!, browserDesignOrigin);
        expect.soft(Object.fromEntries(href.searchParams)).toEqual({ project: projectId, brief: awaitingBrief.designKey });
      }
      expect.soft(await firstSection.innerText()).not.toContain(publishedBrief.title);
      const flatTitles = await flatAll.locator('.dw-card-title').allTextContents();
      expect.soft(flatTitles).toHaveLength(5);
      expect.soft(new Set(flatTitles).size).toBe(flatTitles.length);
      expect.soft(flatTitles).not.toContain('目标稿件');
      expect.soft(await page.locator('main').getByText(awaitingBrief.title, { exact: true }).count(), '需求没有在首页额外浮出一节').toBe(1);
      const badge = firstSection.getByText('新需求', { exact: true });
      expect.soft(await badge.isVisible()).toBe(true);
      await page.getByTestId('view-mode-folders').click();
      const folder = page.locator('.dw-folder').filter({ hasText: libraryFolder });
      await folder.waitFor();
      expect.soft(await folder.innerText()).toContain('1 份待出稿');
      await page.getByTestId('view-mode-all').click();
      await pending.waitFor();
      if (await pending.count() === 1) {
        await pending.click();
        await page.getByRole('heading', { name: awaitingBrief.title }).waitFor();
        await expect.poll(() => views.find(view => view.kind === 'brief')).toEqual({
          kind: 'brief', designKey: awaitingBrief.designKey, sharedAt: awaitingBrief.sharedAt,
        });
        await page.goto(browserDesignUrl());
        await pending.waitFor();
        expect(await badge.isVisible()).toBe(false);
      }

      const failedCard = firstSection.getByRole('article').filter({ hasText: failedTitle });
      const failure = failedCard.getByRole('link', { name: '打开稿件 ' + failedTitle, exact: true });
      expect.soft(await failure.count(), '已续版的稿件仍把实施基线验收失败放在待办图卡').toBe(1);
      if (await failure.count() === 1) {
        expect.soft(await failedCard.innerText()).not.toMatch(/\d+\s+不通过/);
        const title = failedCard.getByRole('link', { name: failedTitle, exact: true });
        expect(await failure.getAttribute('href')).toBe(await title.getAttribute('href'));
        await title.click();
        await page.waitForURL(url => url.searchParams.get('design') === failedDraft.id && url.searchParams.get('tab') === 'accept');
        expect(new URL(page.url()).searchParams.get('version')).toBe('2');
        expect(await page.getByRole('combobox', { name: '稿件版本' }).inputValue()).toBe('2');
        const acceptanceTab = page.getByRole('navigation', { name: '稿件标签' }).getByRole('button', { name: /^验收/ });
        expect(await acceptanceTab.getAttribute('aria-current')).toBe('true');
        expect(await page.locator('.dw-ac-steps').getByText(/PR #41 · 提交/).isVisible()).toBe(true);
      }

      await page.goto(browserDesignUrl({ group: libraryFolder }));
      await page.locator('.dw-library > section').first().waitFor();
      expect.soft(await firstSection.getByRole('heading').innerText()).toMatch(/^待出稿\s*1/);
      expect.soft(await firstSection.getByRole('link', { name: new RegExp(awaitingBrief.title) }).count()).toBe(1);
      expect.soft(await firstSection.innerText()).not.toContain(publishedBrief.title);
    });
  }, 20_000);

  it('未指派的需求可从状态筛选和原文件夹找到，首页不另占一行，认领后从待认领中移除', async () => {
    const input = { ...requirementWorkspace, permissions: { ...workspace.permissions, human: true, steward: true } };
    const home = design('', input);
    expect(home).not.toContain('data-testid="team-briefs"');
    expect(home).not.toContain(awaitingBrief.title);
    expect(text(design('&status=attention', input))).not.toContain(awaitingBrief.title);
    expect(text(design('&group=' + encodeURIComponent(libraryFolder), input))).toContain(awaitingBrief.title);
    const assigned = { ...input, requirements: [{ ...awaitingBrief, assignee: author }] };
    expect(text(design('&status=unassigned', assigned))).not.toContain(awaitingBrief.title);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl());
      const status = page.getByRole('combobox', { name: '状态', exact: true });
      const queue = page.getByRole('link', { name: awaitingBrief.title, exact: true });
      expect(await status.locator('option[value=unassigned]').innerText()).toContain('待认领需求 1');
      await status.selectOption('unassigned');
      await page.waitForURL(url => url.searchParams.get('status') === 'unassigned');
      await queue.waitFor();
      expect(await queue.count()).toBe(1);
      expect(await page.getByText(publishedBrief.title, { exact: true }).count()).toBe(0);
      expect(await page.locator('.dw-library .dw-placeholder').count()).toBe(0);
      expect(await page.locator('.dw-library').evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      await queue.click();
      await page.getByRole('heading', { name: awaitingBrief.title }).waitFor();
    }, { viewport: { width: 375, height: 812 } });
  }, 20_000);

  it('个人筛选与首页各只显示一次本人任务，主动查空队列才出现提示', () => {
    const one = { ...workspace, designs: [], requirements: [{ ...awaitingBrief, assignee: author }] };
    const none = { ...one, requirements: [] };
    expect(design('', none)).not.toContain('没有等你处理');
    expect(text(design('&status=attention', none))).toContain('没有等你处理');
    for (const url of ['', '&status=attention']) {
      const html = design(url, one);
      expect(text(html).split(awaitingBrief.title)).toHaveLength(2);
      expect(text(html)).not.toMatch(/此项目还没有稿件|没有匹配/);
    }
    expect(text(design('&status=attention&q=unrelated', one))).not.toContain(awaitingBrief.title);
  });
  it('A-33 无稿需求提供回原文件夹和开始出稿，撤回从页尾经二次确认', async () => {
    let input = requirementWorkspace;
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl({ brief: awaitingBrief.designKey }));
      const brief = page.locator('.dw-brief');
      const heading = brief.getByRole('heading', { name: awaitingBrief.title });
      await heading.waitFor();
      const nav = page.getByRole('navigation', { name: '位置' }).locator('.dw-crumb-desktop');
      const parent = nav.getByRole('link', { name: libraryFolder });
      expect.soft(await nav.getByRole('link', { name: '设计', exact: true }).count()).toBe(1);
      expect.soft(await parent.count()).toBe(1);
      if (await parent.count() === 1) {
        const href = new URL((await parent.getAttribute('href'))!, browserDesignOrigin);
        expect.soft(Object.fromEntries(href.searchParams)).toEqual({ project: projectId, group: libraryFolder });
      }
      const facts = brief.locator('dl');
      expect.soft((await facts.allTextContents()).join(' '), '交接人和认领的出稿人应分开')
        .toMatch(/所属[\s\S]*项目设置[\s\S]*交接[\s\S]*11月20日[\s\S]*出稿[\s\S]*等设计方认领/);
      const source = new URL((await brief.getByRole('link', { name: /原计划|来源计划/ }).getAttribute('href'))!, browserDesignOrigin);
      expect.soft(source.pathname).toBe('/engineering-planning');
      expect.soft(Object.fromEntries(source.searchParams)).toEqual({ project: projectId, kind: 'plan', item: awaitingBrief.planId });
      const start = heading.locator('xpath=ancestor::header[1]').getByText('开始出稿', { exact: true });
      expect.soft(await start.isVisible(), '开始出稿是未发布需求的主动作').toBe(true);
      if (await start.isVisible()) {
        await start.click();
        const cli = await brief.locator('code:visible').allTextContents();
        expect.soft(cli.some(line => /^cdscli design intake\b/.test(line))).toBe(true);
        const publish = cli.find(line => /^cdscli design publish\b/.test(line));
        expect.soft(publish).toMatch(/--private\b/);
        expect.soft(publish).toMatch(/--intent\s+create/);
        expect.soft(publish).toContain(`--design-key ${awaitingBrief.designKey}`);
        expect.soft(commands, '打开命令说明不会写数据').toEqual([]);
      }

      const revoke = brief.getByRole('button', { name: /^撤回需求交接/ });
      expect.soft(await revoke.locator('xpath=ancestor::footer[1]').count()).toBe(1);
      await revoke.click();
      expect(commands).toEqual([]);
      await page.getByRole('button', { name: '取消', exact: true }).click();
      expect(commands).toEqual([]);
      await revoke.click();
      await page.getByRole('button', { name: '确认撤回', exact: true }).click();
      await expect.poll(() => commands.length).toBe(1);
      expect(commands[0]).toMatchObject({ type: 'brief.revoke', designKey: awaitingBrief.designKey,
        planId: awaitingBrief.planId, expectedVersion: awaitingBrief.planVersion, requestId: expect.any(String) });

      await page.goto(browserDesignUrl({ brief: publishedBrief.designKey }));
      await brief.getByRole('link', { name: '查看稿件' }).waitFor();
      expect(await brief.getByText('开始出稿', { exact: true }).isVisible()).toBe(false);
      input = { ...requirementWorkspace, permissions: { ...requirementWorkspace.permissions, write: false, steward: false } };
      await page.goto(browserDesignUrl({ brief: awaitingBrief.designKey }));
      await heading.waitFor();
      expect(await start.isVisible()).toBe(false);
      expect(await revoke.isVisible()).toBe(false);
      await page.goto(browserDesignUrl({ group: libraryFolder }));
      await page.getByRole('link', { name: new RegExp(awaitingBrief.title) }).waitFor();
    });
  }, 20_000);

  it('A-33 已采用框架的出稿命令可复制，未采用时先指引查看接入清单', () => {
    const scope = { systemId: 'fixture-console', moduleId: 'settings' };
    const requirement: DesignRequirement = { ...awaitingBrief, scope, title: "核对 O'Neil 的设计 $DRAFT_NAME" };
    const module = { id: scope.moduleId, name: libraryFolder };
    const withFramework: DesignWorkspace = { ...workspace, requirements: [requirement], systems: [
      { id: scope.systemId, name: '示例控制台', modules: [{ ...module, framework: frameworkId }] },
    ] };
    const query = '&' + new URLSearchParams({ brief: requirement.designKey, panel: 'brief-start' });
    const markup = design(query, withFramework);
    const scaffold = markup.match(/<code>\s*(cdscli design scaffold\b[^<]+)<\/code>/)?.[1]
      .replaceAll('&#x27;', "'").replaceAll('&quot;', '"');
    expect.soft(scaffold).toMatch(/^cdscli design scaffold\b.*--framework FW-fixture\b.*--framework-version 2\b.*--dir \S+/);
    expect.soft(["'核对 O'\\''Neil 的设计 $DRAFT_NAME'", `'核对 O'"'"'Neil 的设计 $DRAFT_NAME'`], '单引号保护撇号、空格和美元符号')
      .toContain(scaffold?.split(' --title ').at(-1));

    const withoutFramework = { ...withFramework, systems: [{ id: scope.systemId, name: '示例控制台', modules: [module] }] };
    const steps = visibleText(design(query, withoutFramework));
    const intakeAt = steps.indexOf('cdscli design intake');
    const scaffoldAt = steps.indexOf('cdscli design scaffold');
    expect(intakeAt).toBeGreaterThanOrEqual(0);
    expect(scaffoldAt).toBeGreaterThan(intakeAt);
    expect(steps.slice(intakeAt, scaffoldAt)).toMatch(/接入清单[^\n]*(?:采用框架|采用.*框架)/);
  });

  it('A-30 V3 从稳定地址恢复状态、文件夹、标签和框架的交集，并按范围分节', () => {
    function titles(html: string) {
      return Array.from(html.matchAll(/<(?:a|button)\b[^>]*class="[^"]*\bdw-card-title\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|button)>/g),
        ([, value]) => text(value));
    }
    const filters = { status: 'review', tag, framework: frameworkId };
    const selected = design(`&${new URLSearchParams({ ...filters, group: libraryFolder })}`, libraryWorkspace);
    const across = design(`&${new URLSearchParams(filters)}`, libraryWorkspace);
    expect.soft(titles(selected), '四个条件必须同时生效').toEqual(['目标稿件']);
    expect.soft(titles(across).sort(), '跨文件夹仍保留状态、标签与框架筛选').toEqual(['另一文件夹稿件', '目标稿件']);
    expect.soft(selected).not.toContain('aria-label="框架标签"');
    expect.soft(selected).not.toContain('class="dw-side"');
    expect.soft(selected).toMatch(/aria-label="清除[^"]*(评审中|待评审)/);
    expect.soft(selected).toMatch(new RegExp(`aria-label="清除[^\"]*${tag}`));

    const headings = (html: string) => Array.from(html.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/g), ([, value]) => text(value));
    expect.soft(titles(across), '跨文件夹筛选按最新更新时间倒序统一平铺，不拆成多个文件夹小节').toEqual(['另一文件夹稿件', '目标稿件']);
    expect.soft(across).toContain('data-testid="section-all-flat"');
    for (const folder of [libraryFolder, otherFolder]) {
      expect.soft(across.includes(folder), `${folder} 通过卡片内联文件夹微徽章与左轨保留上下文`).toBe(true);
    }
    const folderOnly = design(`&${new URLSearchParams({ group: libraryFolder })}`, libraryWorkspace);
    expect.soft(titles(folderOnly).sort()).toEqual(['其他分类稿件', '另一套框架稿件', '实现阶段稿件', '目标稿件']);
    expect.soft(headings(folderOnly).some(heading => heading.startsWith('待评审'))).toBe(true);
    expect.soft(headings(folderOnly).some(heading => heading.startsWith('设计中'))).toBe(true);
  });

  it('A-20 框架默认进入初衷与范围', () => {
    const html = design(`&framework=${frameworkId}&version=2`);
    const header = html.match(/<nav\b[^>]*aria-label="框架标签"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
    expect(text(header ?? '')).toMatch(/^初衷与范围(?:\s|$)/);
    expect(visibleText(html)).toContain('适用范围');
  });

  it('A-21 框架采用页列出绑定稿、版本状态和同项目未绑定的稿件', () => {
    const html = visibleText(design(`&framework=${frameworkId}&version=2&tab=adoption`));
    expect(html).toContain('采用情况');
    expect(html).toContain(boundTitle);
    expect(html).toContain(latestBoundTitle);
    expect(html).toMatch(/可升级|有新版本/);
    expect(html).toContain('实施基线');
    expect(html).toContain(unboundTitle);
  });

  it('框架历史按版本说明中的完整视口宽度标注窄屏，避免匹配更大宽度的尾数', () => {
    const input = structuredClone(workspace);
    const tags = (note: string) => {
      input.frameworks[0].versions[1].note = note;
      return design(`&framework=${frameworkId}&version=2&tab=history`, input).includes('>窄屏可达</span>');
    };
    expect(tags('适配 375px 手机')).toBe(true);
    expect(tags('适配 375 px 手机')).toBe(true);
    expect(tags('支持窄屏和触控')).toBe(true);
    expect(tags('桌面 1375px，间距 1.375px')).toBe(false);
  });

  it('框架更多工具随触发按钮避边，缩放后可键盘返回且点击菜单项不被外部关闭拦截', async () => {
    await withDesignBrowser(() => workspace, async (page, commands) => {
      await page.goto(browserDesignUrl({ framework: frameworkId, version: '2' }));
      const trigger = page.getByRole('button', { name: '更多工具' });
      await trigger.waitFor();
      await applyFixtureStyles(page, await layoutStyles(await page.content(), [
        ...draftStyles, 'web/src/pages/design-workspace/design-framework-v2.css',
      ]));
      const menu = page.getByRole('menu');
      const scaffold = menu.getByRole('menuitem', { name: /生成脚手架/ });
      await trigger.click();
      await scaffold.waitFor();
      for (const [width, height, theme] of [[1440, 900, 'dark'], [340, 600, 'light']] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        await trigger.scrollIntoViewIfNeeded();
        await expect.poll(() => menu.evaluate(node => {
          const rect = node.getBoundingClientRect();
          return rect.left >= 7 && rect.right <= innerWidth - 7 && rect.top >= 7 && rect.bottom <= innerHeight - 7
            && node.scrollWidth <= node.clientWidth + 1
            && node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
        })).toBe(true);
        if (process.env.CDS_FRAMEWORK_EVIDENCE_DIR) await page.screenshot({
          path: path.join(process.env.CDS_FRAMEWORK_EVIDENCE_DIR, 'framework-more-' + theme + '.png'),
        });
      }
      await page.keyboard.press('Home');
      expect(await menu.getByRole('menuitem').first().evaluate(el => document.activeElement === el)).toBe(true);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      expect(await trigger.evaluate(el => document.activeElement === el)).toBe(true);
      await trigger.click();
      await scaffold.click();
      await page.getByTestId('copy-framework-mcp-template').waitFor();
      expect(await menu.count()).toBe(0);
      expect(commands).toHaveLength(0);
    }, { viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  }, 25_000);

  it('采用页缩到窄屏收起框架工具时同时关闭浮层，再次展开不残留旧菜单', async () => {
    await withDesignBrowser(() => workspace, async (page, commands) => {
      await page.goto(browserDesignUrl({ framework: frameworkId, version: '2', tab: 'adoption' }));
      const trigger = page.getByRole('button', { name: '更多工具' });
      const menu = page.getByRole('menu', { name: '更多工具' });
      await trigger.waitFor();
      await applyFixtureStyles(page, await layoutStyles(await page.content(), [
        ...draftStyles, 'web/src/pages/design-workspace/design-framework-v2.css',
      ]));
      await trigger.click();
      await menu.waitFor();
      await page.setViewportSize({ width: 375, height: 812 });
      await trigger.waitFor({ state: 'hidden' });
      await expect.poll(() => menu.count()).toBe(0);
      await page.getByRole('button', { name: '框架工具', exact: true }).click();
      await trigger.waitFor();
      expect(await trigger.getAttribute('aria-expanded')).toBe('false');
      expect(commands).toHaveLength(0);
    }, { viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  }, 25_000);

  it('全屏框架切换菜单在矮屏内可滚动，退出恢复焦点，切换清除旧版本', async () => {
    const input = structuredClone(workspace);
    input.frameworks.push(...Array.from({ length: 16 }, (_, i) => ({
      ...input.frameworks[0], id: 'FW-option-' + i,
      versions: input.frameworks[0].versions.map(v => ({ ...v, title: '项目框架 ' + i })),
    })));
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl({ mode: 'canvas', framework: frameworkId, version: '1' }));
      const trigger = page.getByTestId('canvas-fw-switcher');
      await trigger.waitFor();
      await applyFixtureStyles(page, await layoutStyles(await page.content(), [
        ...draftStyles, 'web/src/pages/design-workspace/design-framework-v2.css',
      ]));
      const menu = page.getByRole('menu', { name: '切换系统设计框架' });
      await trigger.click();
      await menu.waitFor();
      expect(await menu.getByRole('menuitem').count()).toBe(input.frameworks.length);
      await expect.poll(() => menu.evaluate(node => {
        const box = node.getBoundingClientRect();
        return node.hasAttribute('data-cds-anchored-popover') && box.left >= 7 && box.right <= innerWidth - 7 &&
          box.top >= 7 && box.bottom <= innerHeight - 7 && node.scrollHeight > node.clientHeight;
      })).toBe(true);
      await page.keyboard.press('Tab');
      expect(await menu.getByRole('menuitem').first().evaluate(el => el === document.activeElement)).toBe(true);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      expect(await trigger.evaluate(el => el === document.activeElement)).toBe(true);
      await trigger.click();
      await menu.getByTestId('canvas-sys-FW-option-15').click();
      await menu.waitFor({ state: 'detached' });
      await expect.poll(() => new URL(page.url()).searchParams.get('framework')).toBe('FW-option-15');
      expect(new URL(page.url()).searchParams.has('version')).toBe(false);
      expect(await trigger.innerText()).toContain('项目框架 15');
      expect(commands).toHaveLength(0);
    }, { viewport: { width: 1366, height: 320 }, reducedMotion: 'reduce' });
  }, 25_000);

  it('已发布框架待采用时可读，保留模块默认和稿件绑定，成员采用后才提示升级', async () => {
    const input = structuredClone(workspace);
    const candidate = input.frameworks[0].versions[1];
    input.frameworks[0].versions[0].material.rules = '### R-01 导航\n\n保留返回路径\n\n### R-02 右键打开菜单';
    candidate.note = '新增手机底栏与安全区规范，常用操作移到中央加号。';
    candidate.material.rules = '### R-01 导航\n\n从详情返回原列表位置\n\n| 编号 | 规则 | 检查 |\n|---|---|---|\n| R-03 | 底栏避开安全区 | 触区可达 |';
    candidate.adoption = null;
    candidate.charter = { status: 'draft', intent: '统一评审与分支页的公共控件。', problems: [], nonGoals: [],
      scope: { system: '示例控制台', modules: ['示例模块'] }, owner: author.label };
    input.permissions.review = false;
    const scope = { systemId: 'fixture-console', moduleId: 'settings' };
    const requirement = { ...awaitingBrief, scope };
    input.requirements = [requirement];
    input.systems = [{ id: scope.systemId, name: '示例控制台',
      modules: [{ id: scope.moduleId, name: '示例模块', framework: frameworkId }] }];

    await withDesignBrowser(() => input, async (page, commands) => {
      const candidateUrl = browserDesignUrl({ framework: frameworkId, version: '2', tab: 'adoption' });
      const startUrl = browserDesignUrl({ brief: requirement.designKey, panel: 'brief-start' });
      const boundCard = page.locator('.dw-design-card').filter({ hasText: boundTitle });
      const boundBadge = boundCard.locator('.dw-fw-badge');
      const scaffold = page.locator('code').filter({ hasText: 'cdscli design scaffold' });
      const adopt = page.getByRole('button', { name: '确认采用 v2', exact: true });

      await page.goto(browserDesignUrl());
      await boundBadge.waitFor();
      expect(await boundBadge.innerText()).toContain('v1');
      expect(await boundBadge.innerText()).not.toContain('可升级');
      await page.goto(startUrl);
      await scaffold.waitFor();
      expect(await scaffold.innerText()).toMatch(/--framework-version 1\b/);

      await page.goto(candidateUrl);
      await page.getByText('待采用', { exact: true }).waitFor();
      await page.getByText(/项目正在采用 v1/).waitFor();
      expect(await adopt.isVisible()).toBe(false);
      await page.getByText(/有审批权限的项目成员确认/).waitFor();
      await page.getByRole('button', { name: '复制版本链接' }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(candidateUrl);
      expect(commands).toHaveLength(0);

      input.permissions.review = true;
      await page.goto(browserDesignUrl({ framework: frameworkId }));
      await page.getByRole('link', { name: '查看 v2 变更' }).click();
      await adopt.waitFor();
      const review = page.locator('.fw-adopt');
      expect(await review.innerText()).toContain(candidate.note);
      expect(await review.innerText()).toContain('新增 1 条规则 · 修改 1 条规则 · 移除 1 条规则');
      expect(await review.innerText()).toContain('已绑定的 2 份稿件保留原版本');
      await review.locator('summary').click();
      expect(await review.innerText()).toContain('保留返回路径');
      expect(await review.innerText()).toContain('从详情返回原列表位置');
      expect(await review.innerText()).toContain('移除 R-02');
      expect(await review.innerText()).toContain('触区可达');
      await review.locator('summary').click();
      expect(commands).toHaveLength(0);
      await applyFixtureStyles(page, await layoutStyles(await page.content(), [
        ...draftStyles, 'web/src/pages/design-workspace/design-framework-v2.css',
      ]));
      const evidence = process.env.CDS_FRAMEWORK_EVIDENCE_DIR;
      for (const [width, height, theme] of [[375, 812, 'light'], [1440, 900, 'dark']] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate(value => document.documentElement.dataset.theme = value, theme);
        await page.evaluate(() => document.fonts.ready);
        if (width === 375) {
          expect(await page.locator('.fw-adopt-bindings').evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
          // 等待 ResizeObserver 完成定位，不能用 click 自动滚动掩盖标签被挤到第二行的问题。
          await page.waitForFunction(() => {
            const tab = document.querySelector('.fw2-tabs [data-testid="fw-tab-adoption"][aria-current="true"]');
            if (!tab?.parentElement) return false;
            const bar = tab.parentElement.getBoundingClientRect();
            const box = tab.getBoundingClientRect();
            return box.left >= bar.left && box.right <= bar.right && box.top >= bar.top && box.bottom <= bar.bottom
              && tab.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
          }, undefined, { timeout: 3000 });
        }
        const rect = await adopt.boundingBox();
        expect(rect!.height).toBeGreaterThanOrEqual(44);
        expect(rect!.x).toBeGreaterThanOrEqual(0);
        expect(rect!.x + rect!.width).toBeLessThanOrEqual(width + 1);
        expect(rect!.y).toBeGreaterThanOrEqual(0);
        expect(rect!.y + rect!.height).toBeLessThanOrEqual(height);
        expect(await adopt.evaluate(button => {
          const box = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        })).toBe(true);
        expect(await review.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
        expect(await page.locator('.fw2-shell .ep-button--primary').count()).toBe(1);
        if (evidence) await page.screenshot({ path: path.join(evidence, 'framework-v2-review-' + theme + '.png'), animations: 'disabled' });
        if (width === 375) {
          const tools = page.getByRole('button', { name: '框架工具' });
          await tools.click();
          await page.getByTestId('detail-open-canvas').waitFor();
          await tools.click();
          expect(await page.getByTestId('detail-open-canvas').isVisible()).toBe(false);
        }
      }
      await page.route(`**/api/projects/${projectId}/design/commands`, route => {
        commands.push(route.request().postDataJSON());
        candidate.adoption = { by: author.id, at };
        candidate.charter!.status = 'adopted';
        return route.fulfill({ json: { projectId, reused: false,
          result: { type: 'framework.adopt', frameworkId, version: candidate.version } } });
      });
      await adopt.click();
      await page.getByText('已采用', { exact: true }).waitFor();
      expect(await adopt.isVisible()).toBe(false);
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ type: 'framework.adopt', frameworkId, version: 2, requestId: expect.any(String) });
      if (evidence) await page.screenshot({ path: path.join(evidence, 'framework-v2-adopted.png'), animations: 'disabled' });

      await page.goto(browserDesignUrl());
      await boundBadge.getByText('可升级到 v2', { exact: true }).waitFor();
      expect(await boundBadge.innerText()).toContain('v1');
      await page.goto(startUrl);
      await scaffold.waitFor();
      expect(await scaffold.innerText()).toMatch(/--framework-version 2\b/);
    }, { permissions: ['clipboard-read', 'clipboard-write'], reducedMotion: 'reduce' });
  }, 35_000);

  it('框架采用页只允许确认最新候选，跳过中间草稿并保护过期链接', async () => {
    const input = structuredClone(workspace);
    const versions = input.frameworks[0].versions;
    const nested = (method: string) => '- 触屏\n\n  | 编号 | 描述 | 检查 |\n  |---|---|---|\n  | R-04 | 底栏不遮挡 | ' + method + ' |';
    const section = (method: string, body: string) => [
      '### R-01 返回', nested(method), '```md\n### R-09 标题示例\n```', body,
    ].join('\n\n');
    versions[0].material.rules = section('人工核对', '返回列表顶部');
    versions[1].adoption = null;
    versions[1].material.rules = '## R-02 未发布为默认的过渡规则';
    versions.push({ ...versions[1], version: 3, note: undefined,
      material: { rules: section('自动检查', '保留列表阅读位置') + '\n\n## R-03 新增的规则' } });
    await withDesignBrowser(() => input, async (page, commands) => {
      const open = (version: string) => page.goto(browserDesignUrl({ framework: frameworkId, tab: 'adoption', version }));
      await open('99');
      await page.getByText(/找不到链接指定的框架版本/).waitFor();
      expect(await page.getByRole('button', { name: /确认采用/ }).count()).toBe(0);
      await open('2');
      await page.getByText(/正在查看历史版本 v2/).waitFor();
      expect(await page.getByRole('button', { name: /确认采用/ }).count()).toBe(0);
      await page.getByRole('link', { name: '查看最新 v3' }).click();
      await page.getByRole('button', { name: '确认采用 v3' }).waitFor();
      expect(await page.locator('.fw-adopt-stats').innerText()).toBe('新增 1 条规则 · 修改 2 条规则');
      await page.locator('.fw-adopt-details summary').click();
      const heading = page.locator('.fw-adopt-details li').filter({ hasText: '修改 R-01' });
      expect(await heading.innerText()).toContain('返回列表顶部');
      expect(await heading.innerText()).toContain('保留列表阅读位置');
      expect(await heading.innerText()).not.toContain('底栏不遮挡');
      const row = page.locator('.fw-adopt-details li').filter({ hasText: '修改 R-04' });
      expect(await row.innerText()).toContain('人工核对');
      expect(await row.innerText()).toContain('自动检查');
      expect(commands).toHaveLength(0);
    });
  }, 20_000);

  it('示意稿不增加框架套数，仍能从框架详情进入指定的示意版本', () => {
    const example: DesignEntry = {
      id: 'DSN-fixture-framework-example', projectId, comments: [], runs: [],
      versions: [{ ...first, title: '框架使用示意', group: '框架资料' }],
    };
    const reviewTitle = '旧版被引作示意的普通稿最新待评审';
    const active: DesignEntry = { ...bound, reviewRequested: true, reviewers: [author], versions: [first, second,
      { ...second, version: 3 }, { ...second, version: 4, title: reviewTitle }] };
    const framework = workspace.frameworks[0];
    const revision = framework.versions.at(-1)!;
    const charter = {
      status: 'adopted' as const, intent: '约定控制台常用控件', problems: ['控件排列不一致'], nonGoals: ['业务流程'],
      scope: { system: '合成系统', modules: ['设置'] }, owner: author.label,
    };
    const input: DesignWorkspace = {
      ...workspace, designs: [example, active, latestBound, unbound],
      frameworks: [{ ...framework, versions: [
        { ...framework.versions[0], charter: { ...charter, example: { designId: active.id, version: 2 } } },
        { ...revision, charter: { ...charter, example: { designId: example.id, version: 1 } } },
      ] }],
    };
    const home = design('', input);
    expect(visibleText(home)).toContain('框架 1');
    expect(visibleText(home)).not.toContain('框架使用示意');
    const pending = home.match(/<section\b[^>]*aria-label="等你处理"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? '';
    const unassigned = design('', { ...input, permissions: { ...input.permissions, human: true, steward: true },
      designs: [{ ...active, reviewers: [] }, example] });
    const personal = unassigned.match(/<section\b[^>]*aria-label="等你处理"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? '';
    expect(text(personal)).not.toContain(reviewTitle);
    expect(visibleText(unassigned)).toContain(reviewTitle);
    expect(text(pending)).toContain(reviewTitle);
    expect(text(pending)).toContain('新 V4');
    const frameworks = design('&view=frameworks', input);
    expect([...frameworks.matchAll(/\bdw-framework-card\b/g)]).toHaveLength(1);
    expect(visibleText(frameworks)).toContain('2 份稿件 · 1 份可升级');
    const detail = design(`&framework=${frameworkId}&version=${revision.version}`, input);
    const link = detail.match(new RegExp(`<a[^>]*href="([^\"]+)"[^>]*>示意稿 ${example.id}[^<]*`));
    expect(link).not.toBeNull();
    const destination = new URL(link![1].replaceAll('&amp;', '&'), 'https://cds.fixture.invalid');
    expect(destination.pathname).toBe('/design');
    expect(Object.fromEntries(destination.searchParams.entries())).toEqual({ project: projectId, design: example.id, version: '1' });
    const opened = design('&' + new URLSearchParams({ design: example.id, version: '1' }), input);
    expect(opened).toMatch(/<h1[^>]*>框架使用示意<\/h1>/);
  });

  it('A-03/A-05 稿件页头公开当前版、实施基线、框架、页签及基线操作', () => {
    const html = design(`&design=${bound.id}&version=2&tab=preview`);
    const visible = visibleText(html);
    expect(visible).toContain('V2 · 最新 · 基线 V1');
    expect(html).toContain(frameworkId);
    expect(html).toContain('aria-label="稿件标签"');
    expect(html).toContain('aria-label="稿件分类"');
    expect(html).toContain(`#${tag}`);
    expect(visible).not.toContain('实现仍按基线');
    expect(html).toContain('data-action="freeze"');
  });

  it('A-12 有权限时在当前文件区域展示反馈入口', () => {
    const route = `&design=${bound.id}&version=2&tab=delivery&part=files&file=artifact-doc`;
    const html = design(route);
    const fileHeader = html.match(/<header\b[^>]*class="dw-dl-detail-head dw-dl-reader-head"[^>]*>([\s\S]*?)<\/header>/)?.[1];
    expect(text(fileHeader ?? '')).toContain(deliveryPath);
    expect(text(fileHeader ?? '')).toContain('对这个文件提反馈');
    const readOnly = { ...workspace, permissions: { ...workspace.permissions, feedback: false, write: false } };
    expect(visibleText(design(route, readOnly))).not.toContain('对这个文件提反馈');
  });

  it('A-40 对文件的反馈带当前版路径，保存诉求和验收标准', async () => {
    await withDesignBrowser(() => workspace, async (page, commands) => {
      let releaseAssignees!: () => void;
      const waitForAssignees = new Promise<void>(resolve => { releaseAssignees = resolve; });
      await page.route(url => url.pathname.endsWith('/design') && url.searchParams.get('view') === 'assignees', async route => {
        await waitForAssignees;
        await route.fallback();
      });
      const form = page.locator('.dw-dl-detail form');
      try {
        await page.goto(browserDesignUrl({ design: bound.id, version: '2', tab: 'delivery', part: 'files', file: 'artifact-doc' }));
        await page.getByRole('button', { name: '对这个文件提反馈' }).click();
        await form.getByRole('status', { name: '正在读取可接手的项目成员和智能体' }).waitFor({ state: 'visible' });
        expect(await form.getByRole('button', { name: '提交反馈' }).isDisabled()).toBe(true);
      } finally {
        releaseAssignees();
      }
      await form.locator('textarea[name="ask"]').fill('可以直接读到交付说明的结尾');
      await form.locator('textarea[name="done"]').fill('下一段打开后看到文档尾注');
      await form.getByLabel('交接方').selectOption('fixture-handler');
      await form.getByRole('button', { name: '提交反馈' }).click();
      await expect.poll(() => commands.length).toBe(1);
      expect(commands[0]).toMatchObject({
        type: 'feedback.create', designId: bound.id, version: 2, filePath: deliveryPath, handlerId: 'fixture-handler',
        body: '## 诉求\n\n可以直接读到交付说明的结尾\n\n## 怎么算解决\n\n下一段打开后看到文档尾注',
      });
    });
  }, 15_000);

  it('默认打开最新版，历史评论链接回原版的原画面，两版交付都显示实施反馈', async () => {
    const origin = 'https://cds-layout.fixture.invalid';
    const draftParams = { project: projectId, design: historyDraft.id };
    const draftPath = '/design?' + new URLSearchParams(draftParams);
    const latest = render(DesignWorkspacePage, draftPath, historyWorkspace);
    await withLayout(latest, draftStyles, async page => {
      page.setDefaultTimeout(5000);
      async function renderAddress(url: URL) {
        const markup = render(DesignWorkspacePage, url.pathname + url.search + url.hash, historyWorkspace);
        await page.locator('#root').evaluate((root, html) => { root.innerHTML = html; }, markup);
      }

      const version = page.getByRole('combobox', { name: '稿件版本' });
      const screen = page.getByRole('combobox', { name: '选择画面' });
      const comments = page.getByRole('complementary', { name: '画面评论' });
      const selected = comments.locator('article[data-selected="true"]');
      expect(await version.inputValue()).toBe('2');
      expect(await screen.inputValue()).toBe(currentScreen.id);
      await renderAddress(new URL(draftPath + '&comment=' + encodeURIComponent(currentComment.id), origin));
      expect(await comments.isVisible(), '评论参数会打开当前画面的评论栏').toBe(true);
      expect(await selected.innerText()).toContain(currentComment.body);
      expect(await comments.getByRole('heading', { name: '其他版本的画布评论' }).isVisible()).toBe(true);
      const historyLink = comments.getByRole('link', { name: new RegExp(previousComment.body + '.*V1') });
      const historical = new URL((await historyLink.getAttribute('href'))!, origin);
      expect(historical.origin + historical.pathname).toBe(origin + '/design');
      expect(Object.fromEntries(historical.searchParams)).toEqual({
        ...draftParams, version: '1', screen: previousScreen.id, comment: previousComment.id,
      });
      await renderAddress(historical);
      expect(await version.inputValue()).toBe('1');
      expect(await screen.inputValue()).toBe(previousScreen.id);
      expect(await selected.innerText()).toContain(previousComment.body);
      expect(await selected.innerText()).toContain(previousComment.replies[0].body);
      expect(await selected.getByRole('textbox', { name: '回复' }).isVisible()).toBe(true);

      const feedbackLink = comments.getByRole('link', { name: '查看各版实施反馈' });
      const historicalDelivery = new URL((await feedbackLink.getAttribute('href'))!, origin);
      expect(historicalDelivery.origin + historicalDelivery.pathname).toBe(origin + '/design');
      expect(Object.fromEntries(historicalDelivery.searchParams)).toEqual({ ...draftParams, version: '1', tab: 'delivery', full: 'delivery', part: 'feedback' });
      expect(historicalDelivery.hash).toBe('#dw-delivery-feedback');
      await renderAddress(historicalDelivery);
      for (const viewed of [1, 2]) {
        if (viewed === 2) await renderAddress(new URL('/design?' + new URLSearchParams({ ...draftParams, tab: 'delivery' }), origin));
        expect(await version.inputValue()).toBe(String(viewed));
        for (const thread of [previousFeedback, currentFeedback]) {
          await renderAddress(new URL('/design?' + new URLSearchParams({ ...draftParams, version: String(viewed),
            tab: 'delivery', part: 'feedback', fb: thread.id }), origin));
          const item = page.locator('.dw-dl-detail');
          expect(await item.count()).toBe(1);
          expect(await item.getByRole('button', { name: `V${thread.version} 资料`, exact: true }).isVisible()).toBe(true);
          expect(await item.getByText(thread.body, { exact: true }).isVisible()).toBe(true);
          if (thread.replies.length) expect(await item.getByText(thread.replies[0].body, { exact: true }).isVisible()).toBe(true);
        }
      }
    });
  }, 30_000);

  it('跨版本记录读反馈、保留旧消息，设计库无新反馈角标', async () => {
    const closed: DesignFeedback = { ...previousFeedback, id: 'FDB-fixture-closed', title: '已经处理的旧版反馈',
      body: '可回读的已处理反馈原文', status: 'closed', replies: [], decisions: [
        { decision: 'close', body: '已按原版画面复核关闭', author, at: '2026-11-21T00:00:00.000Z' },
      ] };
    let feedback = [previousFeedback, currentFeedback, closed];
    const seen = { ...viewerBeforeChanges, designs: { [historyDraft.id]: { version: 2 } } };
    await withDesignBrowser(() => ({ ...historyWorkspace, viewer: seen, designs: [{ ...historyDraft, feedback }] }), async (page, _commands, views) => {
      await page.goto(browserDesignUrl());
      const card = page.locator('.dw-design-card').filter({ hasText: boundTitle });
      await card.waitFor();
      expect(await card.getByText('新反馈', { exact: true }).count()).toBe(0);

      const draftPath = { design: historyDraft.id, tab: 'log', log: 'delivery', part: 'feedback' };
      await page.goto(browserDesignUrl(draftPath));
      const list = page.getByLabel('反馈列表');
      const detail = page.locator('.dw-dl-detail');
      expect(await list.innerText()).toContain('2 条进行中');
      for (const thread of [previousFeedback, currentFeedback]) {
        await list.getByRole('button', { name: new RegExp(thread.title) }).click();
        await detail.getByText(thread.body, { exact: true }).waitFor();
        expect(await detail.count()).toBe(1);
      }

      await list.locator('summary').click();
      await list.getByRole('button', { name: new RegExp(closed.title) }).click();
      await detail.locator('[data-item="ask"]').getByText(closed.body, { exact: true }).waitFor();
      await detail.getByRole('heading', { name: /怎么算解决/ }).waitFor();
      await detail.getByText(closed.decisions[0].body, { exact: true }).waitFor();
      expect(views.some(view => view.kind === 'design' && view.feedbackAt)).toBe(true);

      const reply = '旧版反馈在打开记录后收到的新回复';
      feedback = [{ ...previousFeedback, replies: [...previousFeedback.replies,
        { author, at: '2026-11-22T00:00:00.000Z', body: reply }] }, currentFeedback, closed];
      await page.goto(browserDesignUrl({ ...draftPath, fb: previousFeedback.id }));
      await detail.getByText(reply, { exact: true }).waitFor();
      expect(await page.getByRole('combobox', { name: '稿件版本' }).inputValue()).toBe('2');
    });
  }, 20_000);

  it('V29 展开此前往来后为完整列表提供唯一的就绪标记', async () => {
    const thread = { ...previousFeedback, replies: Array.from({ length: 6 }, (_, index) => ({
      author: index === 1 ? { id: 'fixture-implementer', label: '示例实现者', kind: 'impl-agent' as const } : author,
      at: `2026-11-${20 + index}T00:00:00.000Z`,
      body: index === 0 ? '历史往来 1\n\n`a` `b` `c` `d` `e` `f`' : `历史往来 ${index + 1}`,
    })) };
    const input = { ...historyWorkspace, designs: [{ ...historyDraft, feedback: [thread] }] };
    await withDesignBrowser(() => input, async (page, commands) => {
      await page.goto(browserDesignUrl({ design: historyDraft.id, tab: 'log', log: 'delivery', part: 'feedback', fb: thread.id }));
      const detail = page.locator('.dw-dl-detail');
      const list = detail.locator('.dw-fl-talk');
      const ready = detail.locator('.dw-fl-talk[data-history="all"]');
      await list.waitFor();
      expect(await list.getAttribute('data-history')).toBe('recent');
      expect(await ready.count()).toBe(0);
      expect(await list.getByText('历史往来 1', { exact: true }).count()).toBe(0);

      await detail.getByRole('button', { name: /此前 2 条/ }).click();
      await list.getByText('历史往来 1', { exact: true }).waitFor();
      expect(await ready.count()).toBe(1);
      expect(await ready.locator('.dw-fl-msg').count()).toBe(6);
      const authors = ready.locator('.dw-fl-head .dw-fl-who');
      expect(await authors.allTextContents()).toEqual(expect.arrayContaining([
        expect.stringMatching(/示例实现者\s*(?:·\s*)?实现智能体/u), author.label,
      ]));
      const issue = ready.getByText('不好读 · 全文有 6 处代码、路径、哈希或链接，超过 4 处或每百字 1 处；细节放进依据附件或稿件文件', { exact: true });
      expect(await issue.getAttribute('title')).toContain('超过 4 处或每百字 1 处；细节放进依据附件或稿件文件');
      expect(commands).toHaveLength(0);
    });
  }, 20_000);

  it('V33 反馈列表日期使用发言和决定时间', async () => {
    const noReply: DesignFeedback = { ...previousFeedback, createdAt: '2026-11-20T12:00:00.000Z',
      replies: [], stage: 'working', stageAt: '2026-11-26T12:00:00.000Z' };
    const decided: DesignFeedback = { ...noReply, id: 'FDB-fixture-decided',
      replies: [{ author, at: '2026-11-21T12:00:00.000Z', body: '已核对' }],
      decisions: [{ author, at: '2026-11-22T12:00:00.000Z', decision: 'reopen', body: '补充证据' }] };
    const input = { ...historyWorkspace, designs: [{ ...historyDraft, feedback: [noReply, decided] }] };
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl({ design: historyDraft.id, tab: 'log', log: 'delivery', part: 'feedback', fb: noReply.id }));
      expect(await page.locator('[data-fb="FDB-fixture-previous"] time').innerText()).toBe('11月20日');
      expect(await page.locator('[data-fb="FDB-fixture-decided"] time').innerText()).toBe('11月22日');
    });
  }, 20_000);

  it('验收页签直接写明未过项数，旧基线可从当前验收页打开，同项跨场景只计一次', async () => {
    const run = layoutDraft.runs[0];
    const failed = { ...run, cells: [...run.cells, { ...run.cells[0], slot: 'phone-light' as const }] };
    const draft: DesignEntry = { ...layoutDraft, pullRequest: 41, runs: [failed] };
    const input = { ...workspace, designs: [draft] };
    const location = { design: draft.id, version: '4', tab: 'accept' };
    const css = await layoutStyles(design('&' + new URLSearchParams(location), input), draftHeaderStyles);
    await withDesignBrowser(() => input, async page => {
      await page.goto(browserDesignUrl(location));
      await applyFixtureStyles(page, css);
      const tabs = page.getByRole('navigation', { name: '稿件标签' });
      const accept = tabs.getByRole('button', { name: /^验收/ });
      expect(await accept.getAttribute('aria-current')).toBe('true');
      expect(await accept.locator('small').innerText()).toBe('基线 V2 · 1 项未过');
      for (const width of [320, 375, 820, 1280]) {
        await page.setViewportSize({ width, height: 812 });
        expect(await tabs.evaluate(el => el.scrollWidth <= el.clientWidth + 1), width + 'px').toBe(true);
      }
      await accept.click();
      await expect.poll(() => new URL(page.url()).searchParams.get('version')).toBe('2');
      await expect.poll(() => accept.locator('small').innerText()).toBe('1 项未过');
      draft.recordDeployment = { status: 'changed', version: 2, target: 'preview', pullRequest: 41, runId: run.id, items: [] };
      await page.reload();
      expect(await accept.locator('small').innerText()).toBe('上轮 1 项未过');
      expect(await accept.getAttribute('aria-label')).toContain('部署已变化，需重验');
      draft.runs.push({ ...run, id: 'RUN-current', version: 4, verdict: 'needs_evidence',
        cells: [{ ...run.cells[0], status: 'unverified' }] });
      await page.goto(browserDesignUrl(location));
      await accept.waitFor();
      expect(await accept.innerText()).toBe('验收');
    }, { viewport: { width: 375, height: 812 } });
  }, 30_000);

  it.each([false, true])('旧基线未过、交接和换版同时出现时，复制和接手操作互不遮挡（本人 %s）', async mine => {
    const upgrade = { id: 'UPG-previous', startedAt: at, startedBy: author.id, targetVersion: 2, status: 'active' as const };
    const draft: DesignEntry = {
      ...layoutDraft, upgrade, pullRequest: 41, runs: layoutDraft.runs.map(run => ({ ...run, upgradeId: upgrade.id })),
      control: { mine, state: 'waiting', events: [], needsAttention: false, text: '', control: {
        id: 'turn', givenAt: at, note: '核对交接', from: { id: 'build', label: '实现', kind: 'impl-agent' },
        holder: { id: mine ? author.id : 'review', label: 'design-review', kind: 'person' },
      } },
    };
    const markup = design(`&design=${draft.id}&version=4&tab=delivery`, { ...workspace, designs: [draft] });
    await withLayout(markup, [...draftHeaderStyles, 'web/src/pages/design-workspace/design-control.css'], async page => {
      const head = page.locator('.dw-head--draft');
      expect(await head.getByRole('button', { name: /^验收/ }).innerText()).toContain('基线 V2');
      expect(await head.locator('[data-action=control-accept]').count()).toBe(mine ? 1 : 0);
      expect(await head.locator('[data-action=switch-upgrade]').count()).toBe(1);
      expect(await head.getByRole('button', { name: '复制实现提示词' }).count()).toBe(1);
      for (const width of [320, 375, 768, 853, 880, 1024, 1121, 1280, 1440]) {
        await page.setViewportSize({ width, height: 812 });
        const result = await head.evaluate(el => {
          const blocked = [...el.querySelectorAll('button,select,summary')].filter(control => {
            const box = control.getBoundingClientRect();
            return control.checkVisibility() && box.width && box.height
              && !control.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
          });
          return { blocked: blocked.map(node => node.className), width: el.scrollWidth - el.clientWidth,
            holder: el.querySelector('.dw-ctl-line b')!.clientWidth, height: el.offsetHeight };
        });
        expect.soft(result.blocked, width + 'px').toEqual([]);
        expect.soft(result.width, width + 'px').toBeLessThanOrEqual(1);
        expect.soft(result.holder, width + 'px').toBeGreaterThan(24);
        if (width === 1440) expect.soft(result.height).toBeLessThanOrEqual(48);
      }
    });
  }, 20_000);

  it('A-03 稿件页头的标题、页签和操作可达', async () => {
    for (const version of [4, 2]) {
      const markup = design(`&design=${layoutDraft.id}&version=${version}&tab=preview`, { ...workspace, designs: [layoutDraft] });
      await withLayout(markup, draftStyles, async page => {
        for (const [width, height] of desktopSizes) {
          await page.setViewportSize({ width, height });
          const metrics = await measureDraftHeader(page, boundTitle);
          const description = `${width}px V${version}`;
          checkDraftBounds(metrics, width);
          expect.soft(shareRow(metrics.titleGroup), `${description} 标题和状态同排`).toBe(true);
          expect.soft(shareRow(metrics.actionGroup), `${description} 版本和操作同排`).toBe(true);
          expect.soft(metrics.tabsBox.y, `${description} 标签位于标题下方`)
            .toBeGreaterThanOrEqual(Math.max(...metrics.titleGroup.map(box => box.y + box.height)) - 1);
          expect.soft(metrics.headerBox.height, `${description} 页头总高`).toBeLessThanOrEqual(100);
          if (version === 4) {
            expect.soft(await page.getByRole('button', { name: '定为实施基线', exact: true }).count(), `${description} 页头没有常驻定基线动作`).toBe(0);
          }
        }
      });
    }
  }, 15_000);

  it('A-26 长稿名保持单行并保留操作与全名提示', async () => {
    const longDraft: DesignEntry = {
      ...layoutDraft, id: 'DSN-fixture-long', frozen: undefined, reviewRequested: true,
      versions: [{ ...first }, { ...second, title: longTitle }],
    };
    const markup = design(`&design=${longDraft.id}&version=2&tab=preview`, { ...workspace, designs: [longDraft] });
    await withLayout(markup, draftStyles, async page => {
      for (const [width, height] of [desktopSizes[0], desktopSizes[2]]) {
        await page.setViewportSize({ width, height });
        const metrics = await measureDraftHeader(page, longTitle);
        checkDraftBounds(metrics, width);
        expect.soft(metrics.titleAvailable, `${width}px 长标题仍有可见正文`).toBeGreaterThan(0);
        expect.soft(shareRow(metrics.actionGroup), `${width}px 长标题不挤掉动作组`).toBe(true);
        if (width === 1280) {
          expect.soft(metrics.titleMeasured, '1280px 长标题需完整看到').toBeLessThanOrEqual(metrics.titleAvailable + 1);
        } else {
          expect.soft(metrics.titleEllipsis, '853px 截断的长标题显示省略号').toBe('ellipsis');
          expect.soft(metrics.titleTooltip, '853px 标题悬停可回读原全名').toBe(longTitle);
        }
      }
    });
  }, 15_000);

  it('A-05/P6 从稿件信息的基线组进入有权限的定稿操作，并按锁定基线打开对比', async () => {
    const input = { ...workspace, designs: [layoutDraft] };
    const current = `&design=${layoutDraft.id}&version=4`;
    const markup = design(`${current}&tab=diff&compareFrom=2`, input);
    await withLayout(markup, draftStyles, async page => {
      const left = page.getByRole('combobox', { name: '对比左侧版本' });
      const right = page.getByRole('combobox', { name: '对比右侧版本' });
      expect(await left.inputValue()).toBe('2');
      expect(await right.inputValue()).toBe('4');
      expect(await page.getByRole('combobox', { name: '稿件版本' }).locator('option:checked').textContent()).toContain('V4 · 最新');
      expect(await page.getByRole('combobox', { name: '稿件版本' }).locator('option[value="2"]').textContent()).toContain('V2 · 实施基线');
      const trigger = page.getByLabel('更多稿件操作', { exact: true });
      await trigger.click();
      const info = trigger.locator('xpath=..');
      expect(await info.locator('dt').filter({ hasText: /^基线$/ }).isVisible()).toBe(true);
      expect(await info.getByRole('button', { name: '定为实施基线', exact: true }).isVisible()).toBe(true);
      expect(await info.getByRole('button', { name: '撤销定稿', exact: true }).isVisible()).toBe(true);
      expect(await info.getByRole('link', { name: `#${tag}`, exact: true }).isVisible()).toBe(true);
      const popover = info.locator('.dw-info-body');
      for (const [width, height] of infoSizes) {
        await page.setViewportSize({ width, height });
        const metrics = await measureDraftInfo(popover);
        checkDraftInfoBounds(metrics, width);
        expect(metrics.freeze, `${width}px 有可见的定基线动作`).toBeDefined();
        expect.soft(metrics.freeze!.visible, `${width}px 定基线标签完整落在按钮和弹层内`).toBe(true);
        expect.soft(metrics.freeze!.lines, `${width}px 定基线标签占一行`).toBe(1);
        expect.soft(metrics.freeze!.lineGap, `${width}px 定基线按钮另起一行`).toBeGreaterThanOrEqual(-1);
      }
    });
    const readOnly = { ...input, permissions: { ...input.permissions, write: false, review: false, steward: false } };
    const readOnlyHtml = design(`${current}&tab=preview`, readOnly);
    expect(readOnlyHtml).not.toContain('定为实施基线');
    expect(readOnlyHtml).not.toContain('撤销定稿');
  }, 15_000);

  it('A-35 定实施基线须确认旧验收留存、续版不移动基线和记入记录，且确认前不发送命令', async () => {
    const input = { ...workspace, designs: [layoutDraft] };
    await withDesignBrowser(() => input, async (page, commands) => {
      const version = page.getByRole('combobox', { name: '稿件版本' });
      await page.goto(browserDesignUrl({ design: layoutDraft.id }));
      await version.waitFor();
      expect(await version.inputValue()).toBe('4');
      await page.getByRole('button', { name: '对比', exact: true }).click();
      const left = page.getByRole('combobox', { name: '对比左侧版本' });
      const right = page.getByRole('combobox', { name: '对比右侧版本' });
      const baselineShortcut = page.getByRole('button', { name: '和基线 V2 对比', exact: true });
      expect(await left.inputValue()).toBe('2');
      expect(await right.inputValue()).toBe('implementation');
      expect(await baselineShortcut.count()).toBe(1);
      await left.selectOption('3');
      await baselineShortcut.click();
      await page.waitForURL(url => url.searchParams.get('compareFrom') === '2');
      expect(await left.inputValue()).toBe('2');
      expect(await page.getByRole('combobox', { name: '对比右侧版本' }).inputValue()).toBe('4');
      expect(await baselineShortcut.count()).toBe(0);
      const action = page.getByRole('button', { name: /^定为实施基线(?:[.…]+)?$/ });
      const info = page.getByLabel('更多稿件操作', { exact: true });
      const modal = page.getByRole('dialog', { name: /V4.*定为实施基线/ });
      expect(await action.isVisible()).toBe(false);
      await info.click();
      await action.click();
      await modal.waitFor();
      const consequences = await modal.innerText();
      expect.soft(consequences, '明确从实施基线 V2 改到 V4').toMatch(/实施基线[^。\n]*V2[^。\n]*V4/);
      expect.soft(consequences, '明确旧基线及其验收和签收保留').toMatch(/(?:原基线|V2)[^。\n]*验收[^。\n]*签收[^。\n]*保留/);
      expect.soft(consequences, '明确普通续版不会更改当前实施基线').toMatch(/(?:新版本|续版)[^。\n]*(?:不会|不)[^。\n]*(?:改变|移动|变更|自动更新)[^。\n]*基线/);
      expect.soft(consequences, '明确此次定稿写入记录').toMatch(/定稿[^。\n]*(?:记入|写入|记录)[^。\n]*(?:稿件记录|版本记录|谁)/);
      expect(commands).toEqual([]);
      await modal.getByRole('button', { name: '取消', exact: true }).click();
      await modal.waitFor({ state: 'hidden' });
      expect(await page.getByRole('combobox', { name: '对比左侧版本' }).inputValue()).toBe('2');
      expect(commands).toEqual([]);
      if (!(await action.isVisible())) await info.click();
      await action.click();
      await modal.getByRole('button', { name: /^确认.*实施基线$/ }).click();
      await expect.poll(() => commands.length).toBe(1);
      expect(commands[0]).toMatchObject({ type: 'design.freeze', designId: layoutDraft.id, version: 4, requestId: expect.any(String) });
    });
  }, 20_000);

  it('V33 换版入口留足间距，确认后可用新轮次改回', async () => {
    const active = { id: 'UPG-fixture-v2', startedAt: at, startedBy: author.id, targetVersion: 2, status: 'active' as const };
    const input = { ...workspace, designs: [{ ...layoutDraft, frozen: 2, upgrade: active, implementedVersion: 1 }] };
    let recorded: RecordedDesignCommand[] = [];
    const current = () => {
      const switches = recorded.filter(row => row.type === 'implementation.switch');
      const version = switches.at(-1)?.version;
      if (typeof version !== 'number') return input;
      return { ...input, designs: [{ ...input.designs[0], frozen: version,
        upgrade: { ...active, id: 'UPG-fixture-switch-' + switches.length, targetVersion: version } }] };
    };
    const css = await layoutStyles(design(`&design=${layoutDraft.id}&tab=delivery`, input), draftHeaderStyles);
    await withDesignBrowser(current, async (page, commands) => {
      recorded = commands;
      await page.goto(browserDesignUrl({ design: layoutDraft.id, version: '2', tab: 'delivery' }));
      await applyFixtureStyles(page, css);
      const version = page.getByRole('combobox', { name: '稿件版本' });
      const change = page.getByRole('button', { name: '改为实施 V4', exact: true });
      const copy = page.getByRole('button', { name: '复制实现提示词', exact: true });
      await version.waitFor();
      expect(await change.count()).toBe(0);
      await version.selectOption('4');
      await change.waitFor();
      expect(await version.locator('option:checked').textContent()).toContain('实施 V2');
      expect(commands).toEqual([]);
      for (const width of [1280, 1024, 375]) {
        await page.setViewportSize({ width, height: 812 });
        await change.click({ trial: true, timeout: 2_500 });
        await copy.click({ trial: true, timeout: 2_500 });
        expect.soft(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        expect.soft(await page.locator('.dw-draft-tabbar').innerText()).not.toContain('已实现');
        const changeBox = (await change.boundingBox())!;
        const copyBox = (await copy.boundingBox())!;
        const gap = width >= 1024 ? copyBox.x - changeBox.x - changeBox.width
          : changeBox.y - copyBox.y - copyBox.height;
        expect.soft(gap, `${width}px 视口的换版和复制按钮间距`).toBeGreaterThanOrEqual(8);
      }
      await change.click();
      const success = page.getByRole('status').filter({ hasText: '已从 V2 改为实施 V4，V2 的验收记录保留。' });
      const undo = success.getByRole('button', { name: '改回 V2', exact: true });
      await success.waitFor();
      await expect.poll(() => success.evaluate(node => document.activeElement === node)).toBe(true);
      await expect.poll(() => version.locator('option:checked').textContent()).toContain('正在实施');
      expect(commands).toEqual([{ type: 'implementation.switch', designId: layoutDraft.id, version: 4,
        expectedUpgradeId: active.id, requestId: expect.any(String) }]);
      expect(await page.getByRole('dialog').count()).toBe(0);

      await undo.click();
      await page.getByRole('status').filter({ hasText: '已改回实施 V2。' }).waitFor();
      expect(commands[1]).toMatchObject({ type: 'implementation.switch', version: 2, expectedUpgradeId: 'UPG-fixture-switch-1',
        reason: expect.stringMatching(/V2.*V4/), requestId: expect.any(String) });
      expect(commands[1].requestId).not.toBe(commands[0].requestId);
      await expect.poll(() => copy.locator('small').innerText()).toBe('V2');

      const info = page.getByLabel('更多稿件操作', { exact: true });
      await info.click();
      await page.getByRole('button', { name: '结束实施 V2', exact: true }).click();
      await page.getByRole('dialog', { name: '结束实施 V2' }).getByRole('button', { name: '取消', exact: true }).click();
      await version.selectOption('1');
      await page.getByRole('button', { name: '改为实施 V1', exact: true }).click();
      const reason = page.getByRole('dialog', { name: '改为实施 V1' });
      expect(await reason.getAttribute('data-design-panel')).toBe('switch');
      expect(await reason.innerText()).toContain('为什么实施 V1，不是最新的 V4');
      expect(await reason.innerText()).toContain('理由会');
      expect(await reason.getByRole('button', { name: '改为实施 V1', exact: true }).isDisabled()).toBe(true);
      expect(commands).toHaveLength(2);
    });
  }, 25_000);

  it('默认以锁定版对照同版、同画面和同主题的真实截图，提示和取证入口对应实际缺项', async () => {
    const approved: DesignScreen = { id: 'approved-view', name: '获准版界面', route: '#approved', impl: '/fixture/approved',
      viewport: 'desktop', themes: ['light', 'dark'] };
    const appendix: DesignScreen = { ...approved, id: 'approved-extra', name: '获准版第二个界面', impl: null };
    const latest: DesignScreen = { ...approved, id: 'draft-view', name: '续稿界面', impl: '/fixture/draft' };
    const target = { ...second, screens: [approved, appendix] };
    const head = { ...second, version: 4, screens: [latest] };
    const run: DesignRun = { id: 'RUN-compare-v2', version: 2, pullRequest: 41, commit: 'e'.repeat(40), createdAt: at,
      previewUrl: 'https://preview.fixture.invalid', verdict: 'needs_evidence', issues: {}, cells: [], upgradeId: 'UPG-compare-v2',
      visual: {
        'approved-view/desktop-light': { imageId: 'fixture-actual', referenceImageId: 'fixture-reference',
          measured: { width: 1280, height: 800, path: approved.impl!, theme: 'light' }, checks: {}, at, by: author.id },
        'approved-view/desktop-dark': { imageId: 'fixture-wrong-path',
          measured: { width: 1280, height: 800, path: latest.impl!, theme: 'dark' }, checks: {}, at, by: author.id },
      } };
    const draft: DesignEntry = { ...bound, frozen: 2, pullRequest: 41, versions: [first, target, head],
      upgrade: { id: 'UPG-compare-v2', targetVersion: 2, fromVersion: 1, startedAt: at, startedBy: author.id, status: 'active' },
      runs: [run, { ...run, id: 'RUN-unrelated', pullRequest: 88, visual: undefined }] };
    let hasImplementation = false;
    const expanded: number[] = [];
    await withDesignBrowser(url => {
      const version = Number(url?.searchParams.get('version')) || 4;
      if (url) expanded.push(version);
      return { ...workspace, designs: [{ ...draft, pullRequest: hasImplementation ? draft.pullRequest : undefined,
        versions: draft.versions.map(row => row.version === version ? row : { ...row, prototypeId: '', screens: [] }),
        runs: hasImplementation ? draft.runs.map(row => row.version === version ? row : { ...row, visual: undefined }) : [] }] };
    }, async page => {
      const current = { design: draft.id, version: '4', compare: '1', screen: approved.id };
      let shotAvailable = false;
      await page.route(`**/api/projects/${projectId}/design/artifacts/fixture-actual`,
        route => shotAvailable ? route.fulfill({ contentType: 'image/png', body: thumbnailPng }) : route.fulfill({ status: 404 }));
      await page.goto(browserDesignUrl(current));
      const canvas = page.locator('.dw-canvas');
      const missing = canvas.getByText('尚未关联实现预览或验收运行', { exact: true });
      await missing.waitFor();
      expect(await canvas.getByRole('link', { name: '打开验收', exact: true }).getAttribute('href')).toContain('version=2');

      hasImplementation = true;
      await page.reload();
      await canvas.getByText('实拍图片暂时无法读取', { exact: true }).waitFor();
      shotAvailable = true;
      await canvas.getByRole('button', { name: '重试加载', exact: true }).click();
      const screenshot = canvas.getByRole('img', { name: '获准版界面真实页面截图' });
      await screenshot.waitFor();
      expect(await page.getByRole('combobox', { name: '对比左侧版本' }).inputValue()).toBe('2');
      expect(await page.getByRole('combobox', { name: '对比右侧版本' }).inputValue()).toBe('implementation');
      expect(await screenshot.getAttribute('src')).toContain('/artifacts/fixture-actual');
      await expect.poll(() => screenshot.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      expect(await page.getByRole('combobox', { name: '选择画面' }).locator('option').allTextContents())
        .toEqual(['1 / 2 · 获准版界面', '2 / 2 · 获准版第二个界面']);
      expect(expanded).toContain(2);
      await page.getByRole('button', { name: '切换为深色', exact: true }).click();
      await canvas.getByText('本次运行缺少该画面和主题的实拍', { exact: true }).waitFor();
      expect(await screenshot.count()).toBe(0);
      const acceptance = new URL((await canvas.getByRole('link', { name: '打开验收' }).getAttribute('href'))!, browserDesignOrigin);
      expect(acceptance.searchParams.get('run')).toBe(run.id);
      expect(acceptance.searchParams.get('compare-slot')).toBe('desktop-dark');
      await page.getByRole('combobox', { name: '选择画面' }).selectOption(appendix.id);
      await canvas.getByText('此画面待绑定实现地址', { exact: true }).waitFor();
      await page.reload();
      await canvas.getByText('此画面待绑定实现地址', { exact: true }).waitFor();
      expect(await page.getByRole('combobox', { name: '选择画面' }).inputValue()).toBe(appendix.id);
    }, { viewport: { width: 1280, height: 800 } });
  }, 25_000);

  it('A-27 稿件信息有具名分组，危险操作在底部靠右，缩窄后仍在视口内', async () => {
    const entry: DesignEntry = {
      ...layoutDraft,
      versions: layoutDraft.versions.map(version => ({ ...version, sourceVerification: 'git' })),
    };
    const markup = design(`&design=${entry.id}&version=2&tab=preview`, { ...workspace, designs: [entry] });
    await withLayout(markup, draftStyles, async page => {
      await page.setViewportSize({ width: 1280, height: 800 });
      expect(await page.locator('.dw-draft-heading').innerText()).not.toContain('可升级到');
      const info = page.getByLabel('更多稿件操作', { exact: true });
      await info.click();
      const popover = info.locator('xpath=..').locator('.dw-info-body');
      const groupNames = await popover.locator('dt').allTextContents();
      expect(groupNames).toEqual(expect.arrayContaining(['发布', '来源', '基线', '框架', '评审人', '说明', '决策']));
      const framework = popover.locator('dt').filter({ hasText: /^框架$/ }).locator('xpath=following-sibling::dd[1]');
      expect(await framework.innerText()).toContain('可升级到 v2');
      const footer = popover.locator('footer');
      const settings = footer.getByRole('button', { name: '设置评审人', exact: true });
      const revoke = footer.getByRole('button', { name: '撤销定稿', exact: true });
      expect(await settings.isVisible()).toBe(true);
      expect(await footer.getByRole('button', { name: '固定版本分享', exact: true }).isVisible()).toBe(true);
      expect(await revoke.isVisible()).toBe(true);
      expect(await revoke.evaluate(element => getComputedStyle(element).color)).not.toBe(await settings.evaluate(element => getComputedStyle(element).color));
      for (const [width, height] of infoSizes) {
        await page.setViewportSize({ width, height });
        const [panel, actions, facts, danger] = await Promise.all([popover, footer, popover.locator('dl'), revoke].map(node => node.boundingBox()));
        expect(panel, `${width}px 信息弹层可见`).not.toBeNull();
        expect.soft(panel!.x, `${width}px 信息弹层左边缘`).toBeGreaterThanOrEqual(0);
        expect.soft(panel!.x + panel!.width, `${width}px 信息弹层右边缘`).toBeLessThanOrEqual(width + 1);
        expect.soft(panel!.y + panel!.height, `${width}px 信息弹层底边`).toBeLessThanOrEqual(height + 1);
        expect.soft(actions!.y, `${width}px 操作在信息组下面`).toBeGreaterThanOrEqual(facts!.y + facts!.height - 1);
        expect.soft(danger!.x + danger!.width, `${width}px 撤销定稿贴近操作区右侧`).toBeGreaterThanOrEqual(actions!.x + actions!.width - 3);
        const metrics = await measureDraftInfo(popover);
        checkDraftInfoBounds(metrics, width);
        expect(metrics.revoke, `${width}px 有可见的撤销定稿动作`).toBeDefined();
        expect.soft(metrics.revoke!.width, `${width}px 撤销定稿没有铺满操作区`).toBeLessThan(metrics.revoke!.footerWidth - 1);
        expect.soft(metrics.revoke!.centerOffset, `${width}px 撤销定稿文字在按钮内居中`).toBeLessThanOrEqual(2);
        expect.soft(metrics.revoke!.visible, `${width}px 撤销定稿标签完整`).toBe(true);
      }
    });
  }, 15_000);

  it('A-28 在 375px 触控视口可操作三个页签，无横向滚动', async () => {
    const markup = design(`&design=${layoutDraft.id}&version=4&tab=preview`, { ...workspace, designs: [layoutDraft] });
    await withLayout(markup, draftHeaderStyles, async page => {
      const metrics = await measureDraftHeader(page, boundTitle);
      checkDraftBounds(metrics, 375);
      expect(metrics.touchPoints, '使用 375px 触控视口').toBeGreaterThan(0);
      expect.soft(shareRow(metrics.titleGroup), '手机标题组各项同排').toBe(true);
      expect.soft(shareRow(metrics.actionGroup), '手机动作组各项同排').toBe(true);
      const titleBottom = Math.max(...metrics.titleGroup.map(box => box.y + box.height));
      const actionsTop = Math.min(...metrics.actionGroup.map(box => box.y));
      const actionsBottom = Math.max(...metrics.actionGroup.map(box => box.y + box.height));
      expect.soft(actionsTop, '稿件动作另起一行，位于标题下方').toBeGreaterThanOrEqual(titleBottom);
      expect.soft(metrics.tabsBox.y, '页签位于稿件动作下方').toBeGreaterThanOrEqual(actionsBottom);
      expect.soft(metrics.titleAvailable, '手机标题完整可读').toBeGreaterThanOrEqual(metrics.titleMeasured - 1);
      expect.soft(actionsTop - metrics.headerBox.y, '手机动作顶部与稿件参考的距离').toBeCloseTo(32, 0);
      expect.soft(metrics.tabsBox.y - metrics.headerBox.y, '手机页签顶部与稿件参考的距离').toBeCloseTo(66, 0);
      expect.soft(metrics.actionGroup[0].x, '版本选择位于手机动作行左侧').toBeCloseTo(metrics.headerBox.x, 0);
      expect.soft(metrics.information.x + metrics.information.width, '手机稿件信息位于动作行右侧')
        .toBeGreaterThanOrEqual(metrics.headerBox.x + metrics.headerBox.width - 6);
      expect.soft(metrics.tabOverflow, '三个页签完整可见').toBeLessThanOrEqual(1);
      const more = page.getByLabel('更多稿件操作', { exact: true });
      expect(await page.getByRole('button', { name: '定为实施基线', exact: true }).isVisible()).toBe(false);
      await more.click();
      expect(await page.getByRole('button', { name: '定为实施基线', exact: true }).isVisible()).toBe(true);
    }, { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  }, 15_000);

  it('工程规划默认仅载入决策记录，按结论、原因和日常说法搜索，不显示处理入口', () => {
    vi.mocked(usePlanningRead).mockClear();
    const markup = render(EngineeringPlanningPage, '/engineering-planning?project=' + projectId);
    const endpoints = vi.mocked(usePlanningRead).mock.calls.map(([endpoint]) => endpoint).filter(Boolean);
    expect(endpoints).toEqual(['/api/projects', '/api/projects/' + projectId + '/planning?view=history']);
    expect(markup).toContain('搜索决策和原因');
    expect(markup).toContain(recap.title);
    expect(markup).toContain(recap.rationale);
    expect(markup).toContain(recap.day);
    expect(text(markup)).not.toMatch(/新建落地计划|记一个决策|采纳为决策|待你确认|确认修订|驳回|债务分支|用于窄屏回归|CLI 协作|ADR-fixture/);
    for (const query of ['守着页面', 'Ｅｘｐｏｒｔ 通知', '文件下载', 'ADR-fixture']) {
      expect(matchingDecisions([recap, { ...recap, status: 'proposed' }], query)).toEqual([recap]);
    }
    expect(matchingDecisions([recap], '文件下载 其他业务')).toEqual([]);
  });

  it('落地计划保留已关联的计划，待确认只统计计划和债务', () => {
    const base = { id: 'PRO-fixture', projectId, version: 1, createdAt: at, updatedAt: at, status: 'pending' as const,
      author: { kind: 'agent' as const, id: 'runner', label: '助手' }, source: { type: 'manual' as const, ref: 'fixture' } };
    const data: PlanningBoard = { ...board, proposals: [
      { ...base, kind: 'decision', draft: { title: '待确认的决定' } },
      { ...base, id: 'PRO-plan', kind: 'plan', draft: { title: '待确认的计划' } },
      { ...base, id: 'PRO-debt', kind: 'debt', status: 'rejected', draft: { title: '已驳回的债务' } },
    ], decisions: [{ ...base, status: 'accepted', id: recap.id, title: recap.title }],
    plans: [{ ...board.plans[0], decisionId: recap.id, dueAt: '2026-01-01' }] };
    expect(planningBoardSummary(data)).toEqual({ pending: 1, stuck: 1 });
    const markup = render(EngineeringPlanningPage, '/engineering-planning?project=' + projectId + '&view=plan');
    expect(markup).not.toMatch(/记一个决策|采纳为决策|确认修订/);
    expect(markup).toContain('新建落地计划');
  });

  it('A-02/A-23 等效缩放和手机看板左缘、整页宽度与页面动作可达', async () => {
    const markup = render(EngineeringPlanningPage, `/engineering-planning?project=${projectId}&view=plan`);
    expect(markup).toContain('用于窄屏回归的推进计划');
    await withLayout(markup, [
      'web/src/pages/engineering-planning/planning.css',
      'web/src/pages/engineering-planning/planning-workspace-layout.css',
      'web/src/pages/engineering-planning/planning-shell.css',
      'web/src/pages/engineering-planning/planning-decision.css',
      'web/src/pages/engineering-planning/planning-timeline.css',
    ], async page => {
      for (const [width, height] of [[1024, 640], [853, 533], [375, 812]]) {
        await page.setViewportSize({ width, height });
        const metrics = await page.evaluate(() => {
          const board = document.querySelector<HTMLElement>('.ep-advancement-board')!;
          board.scrollLeft = 0;
          const lanes = Array.from(board.querySelectorAll<HTMLElement>('.ep-advancement-lane'), lane => lane.getBoundingClientRect());
          const cardLists = [...board.querySelectorAll<HTMLElement>('.ep-advancement-cards')];
          const narrowVertical = cardLists.flatMap(list => {
            const overflow = getComputedStyle(list).overflowY;
            return overflow !== 'visible' && list.scrollHeight > list.clientHeight + 1
              ? [{ lane: list.parentElement?.getAttribute('aria-label'), overflow, height: list.clientHeight, content: list.scrollHeight }] : [];
          });
          const main = board.closest('main')!;
          const actions = Array.from(document.querySelectorAll('.ep-page-actions :is(button, summary)')).filter(action => {
            const closed = action.closest('details:not([open])');
            return !closed || closed.querySelector(':scope > summary')?.contains(action);
          }).map(action => ({ label: action.getAttribute('aria-label') || action.textContent?.trim(), box: action.getBoundingClientRect() }))
            .filter(({ box }) => box.width > 0 && box.height > 0);
          const clipped = actions.filter(({ box }) => box.left < 0 || box.right > innerWidth + 1)
            .map(({ label, box }) => ({ label, left: Math.round(box.left), right: Math.round(box.right) }));
          return {
            documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth,
            boardWidth: board.clientWidth, boardContentWidth: board.scrollWidth,
            mainScrolls: main.scrollHeight > main.clientHeight + 1,
            cards: Math.max(...cardLists.map(list => list.querySelectorAll(':scope > .ep-advancement-card').length)),
            narrowVertical,
            firstLaneInside: lanes.length === 4 && lanes[0].width > 0 && lanes[0].height > 0
              && lanes[0].left >= Math.max(0, board.getBoundingClientRect().left) - 1 && lanes[0].right <= innerWidth + 1,
            actions: actions.length, clipped,
            mobileStacked: lanes.every((lane, i) => i === 0 || lane.top >= lanes[i - 1].bottom - 1 && Math.abs(lane.left - lanes[0].left) < 1),
          };
        });
        expect(metrics.documentWidth, `${width} px 时文档宽度`).toBeLessThanOrEqual(metrics.viewportWidth + 1);
        expect(metrics.firstLaneInside, `${width} px 时最左列可见`).toBe(true);
        expect(metrics.actions, `${width} px 时存在页面动作`).toBeGreaterThan(0);
        expect(metrics.clipped, `${width} px 时页面动作可见`).toEqual([]);
        if (width !== 375) {
          expect(metrics.cards, `${width} px 用真实卡片压测列高`).toBe(12);
          expect(metrics.mainScrolls, `${width} px 由主内容统一纵向滚动`).toBe(true);
          expect(metrics.boardContentWidth, `${width} px 看板自身不能横向溢出`).toBeLessThanOrEqual(metrics.boardWidth + 1);
          expect(metrics.narrowVertical, `${width} px 卡片列表不能独立纵向滚动或裁切`).toEqual([]);
        }
        if (width === 375) expect(metrics.mobileStacked).toBe(true);
      }
    });
  }, 25_000);

  it('A-31 原型或旧响应只有上次访问时间时仍能区分新旧稿、需求及反馈', () => {
    const older = libraryDraft('legacy-viewed', '较早发布的示例稿', libraryFolder, 17, {}, false);
    const newer = libraryDraft('legacy-unread', '最近发布的示例稿', libraryFolder, 20, {}, false);
    const earlier = '2026-11-17T00:00:00.000Z';
    const staleBrief = { ...awaitingBrief, designKey: 'settings/earlier-reference', title: '上次访问前的示例需求', sharedAt: earlier };
    const library = {
      ...workspace,
      designs: [{ ...older, feedback: [{ ...currentFeedback, createdAt: earlier }] }, { ...newer, feedback: [currentFeedback] }],
      requirements: [staleBrief, awaitingBrief],
      viewer: { lastVisitAt: '2026-11-18T00:00:00.000Z' } as DesignViewerState,
    };
    const html = design('', library);
    const cards = [...html.matchAll(/<article\b[^>]*class="[^"]*\bdw-design-card\b[^"]*"[^>]*>([\s\S]*?)<\/article>/g)]
      .map(([, card]) => text(card));
    const olderCard = cards.find(card => card.includes(older.versions.at(-1)!.title));
    const newerCard = cards.find(card => card.includes(newer.versions.at(-1)!.title));
    expect(olderCard).toBeDefined();
    expect(olderCard).not.toMatch(/新 V|新稿|新反馈/);
    expect(newerCard).toContain('新 V2');
    expect(newerCard).not.toContain('新反馈');

    expect(html).not.toContain(staleBrief.title);
    expect(html).not.toContain(awaitingBrief.title);
    const queue = design('&status=unassigned', library);
    const briefRows = [...queue.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)]
      .map(([, row]) => text(row));
    const staleRow = briefRows.find(row => row.includes(staleBrief.title));
    expect(staleRow).toBeDefined();
    expect(staleRow).not.toContain('新需求');
    expect(briefRows.find(row => row.includes(awaitingBrief.title))).toContain('新需求');
  });
});

const v37ActorImpl = { id: 'project-key:record-implementer', label: 'admin', kind: 'impl-agent' as const };
const v37ActorHuman = { id: 'fixture-human-admin', label: 'admin', kind: 'person' as const };
const v37ActorLegacy = { id: 'basic:admin', label: 'admin' };
const v37ActorDesign = { id: 'project-key:record-designer', label: '设计智能体', kind: 'design-agent' as const };
const v37ActorNow = '2026-12-03T12:00:00.000Z';
const v37ActorTurnAt = '2026-11-27T00:00:00.000Z';
const v37ActorImplMove = '实现方已经核对设置页的交付提示。';
const v37ActorHumanReply = '真人管理员确认需要保留原说明。';
const v37ActorLegacyReply = '旧管理员记录原有说明。';
const v37ActorDesignReply = '设计方同意保留当前说明。';
const v37ActorFeedback: DesignFeedback = {
  ...currentFeedback, id: 'FDB-fixture-v37-identity', title: '交付提示的署名核对', version: 37,
  author: v37ActorImpl, handler: v37ActorDesign, confirmer: v37ActorHuman, createdAt: v37ActorTurnAt,
  body: '## 诉求\n\n请显示交付说明原文。\n\n## 怎么算解决\n\n记录保留原姓名和可信角色。',
  stage: 'review', stageAt: v37ActorTurnAt, turn: { no: 3, seat: 'confirmer', round: 0, at: v37ActorTurnAt },
  transitions: [{ action: 'deliver', author: v37ActorImpl, at: v37ActorTurnAt, body: v37ActorImplMove, turn: 2, next: 'confirmer' }],
  replies: [{ author: v37ActorHuman, at: '2026-11-29T00:00:00.000Z', body: v37ActorHumanReply },
    { author: v37ActorDesign, at: '2026-11-30T00:00:00.000Z', body: v37ActorDesignReply },
    { author: v37ActorLegacy, at: '2026-12-01T00:00:00.000Z', body: v37ActorLegacyReply }],
};
const v37ActorDraft: DesignEntry = {
  ...guidedDraft, id: 'DSN-fixture-v37-feedback-recheck', frozen: 37, comments: [],
  versions: [{ ...guidedVersion, version: 37, title: '交付消息设置', createdAt: '2026-11-26T00:00:00.000Z' }],
  feedback: [v37ActorFeedback, ...Array.from({ length: 5 }, (_, i): DesignFeedback => ({
    ...v37ActorFeedback, id: `FDB-fixture-v37-other-${i}`, title: `附带反馈 ${i + 1}`, author: v37ActorHuman,
    turn: undefined, transitions: [], replies: i === 0 ? Array.from({ length: 63 }, (_, n) => ({
      author: v37ActorDesign, at: '2026-11-28T00:00:00.000Z', body: `登记演示往来 ${n + 1}`,
    })) : [],
  })), { ...previousFeedback, id: 'FDB-fixture-v37-closed', title: '历史完结问题', version: 37, status: 'closed', replies: [] }],
};
const v37ActorWorkspace: DesignWorkspace = {
  ...workspace, designs: [v37ActorDraft], permissions: { ...workspace.permissions, actorId: v37ActorHuman.id },
  viewer: { designs: { [v37ActorDraft.id]: { version: 37, recordAt: '2026-11-25T00:00:00.000Z' } }, briefs: {} },
};
const v37ActorAddress = { design: v37ActorDraft.id, version: '37', tab: 'log', log: 'versions' };
const v37ActorRecord = { ...v37ActorAddress, log: 'delivery', part: 'feedback' };
const v37ActorStyles = [...draftHeaderStyles, 'web/src/pages/design-workspace/design-feedback-turn.css'];
const implementationAdmin = /admin\s*(?:·\s*)?实现智能体/u;

async function v37ActorEvidence(page: Page, name: string, data: unknown) {
  const directory = process.env.CDS_DESIGN_QA_EVIDENCE;
  if (!directory) return;
  await page.screenshot({ path: path.join(directory, name + '.png'), animations: 'disabled' });
  await writeFile(path.join(directory, name + '.json'), JSON.stringify(data, null, 2) + '\n');
}

describe('V37 三处页面复验', () => {
  let feedbackCss: string, recordCss: string;
  beforeAll(async () => {
    [feedbackCss, recordCss] = await Promise.all([
      layoutStyles(design('&' + new URLSearchParams({ ...v37ActorRecord, fb: v37ActorFeedback.id }), v37ActorWorkspace), v37ActorStyles),
      layoutStyles(design('&' + new URLSearchParams(v37ActorAddress), v37ActorWorkspace), v37ActorStyles),
      getFixtureBrowser(), getBrowserDesignScript(),
    ]);
  }, 45_000);

  it('375 像素浅色深色的反馈时钟完整呈现两天时限，容器较窄时换行', async () => {
    await withDesignBrowser(() => v37ActorWorkspace, async page => {
      await page.clock.setFixedTime(new Date(v37ActorNow));
      for (const theme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width: 375, height: 812 });
        await page.goto(browserDesignUrl(v37ActorRecord));
        await page.evaluate(value => {
          document.documentElement.dataset.theme = value;
          document.documentElement.classList.toggle('dark', value === 'dark');
        }, theme);
        await applyFixtureStyles(page, feedbackCss);
        const list = page.getByLabel('反馈列表');
        const clock = list.locator(`[data-fb="${v37ActorFeedback.id}"] .dw-fl-clock`);
        await clock.waitFor();
        const measure = () => clock.evaluate(node => {
          const line = node.closest('.dw-fl-l2')!;
          const stage = line.querySelector('.dw-fl-stage')!;
          const range = document.createRange();
          range.selectNodeContents(node);
          const rects = Array.from(range.getClientRects());
          const box = node.getBoundingClientRect();
          const wrapped = new Set(rects.map(rect => Math.round(rect.top))).size > 1
            || box.top >= stage.getBoundingClientRect().bottom - 1;
          return { text: (node as HTMLElement).innerText, wrapped, clockOverflow: node.scrollWidth - node.clientWidth,
            listOverflow: line.scrollWidth - line.clientWidth, documentOverflow: document.documentElement.scrollWidth - innerWidth };
        });
        const mobile = await measure();
        await v37ActorEvidence(page, `feedback-deadline-375-${theme}`, mobile);
        expect.soft(mobile.text, theme).toMatch(/限\s*2\s*天/u);
        expect.soft(Math.max(mobile.clockOverflow, mobile.listOverflow, mobile.documentOverflow), theme).toBeLessThanOrEqual(1);

        // Keep the real phone viewport and exercise shorter space available to the same feedback row.
        await list.evaluate(node => { (node as HTMLElement).style.maxInlineSize = '220px'; });
        const narrow = await measure();
        await v37ActorEvidence(page, `feedback-deadline-narrow-${theme}`, narrow);
        expect.soft(narrow.text, theme).toMatch(/限\s*2\s*天/u);
        expect.soft(narrow.wrapped, `${theme} 窄容器中时限换行`).toBe(true);
        expect.soft(Math.max(narrow.clockOverflow, narrow.listOverflow, narrow.documentOverflow), `${theme} 窄容器中时限完整可见`).toBeLessThanOrEqual(1);

        await list.evaluate(node => { (node as HTMLElement).style.removeProperty('max-inline-size'); });
        await list.locator(`[data-fb="${v37ActorFeedback.id}"]`).click();
        const detail = page.locator('.dw-dl-detail');
        await detail.locator('.dw-clock-seats').waitFor();

        for (const width of [375, 320]) {
          await page.setViewportSize({ width, height: 812 });
          const sizing = await detail.evaluate(node => {
            const overflow = (box: Element) => box.scrollWidth - box.clientWidth;
            const seats = Array.from(node.querySelectorAll('.dw-clock-seats li')).map(seat => {
              const badge = seat.querySelector('strong em');
              const name = seat.querySelector('strong b');
              const range = document.createRange();
              if (badge) range.selectNodeContents(badge);
              return { label: (seat.querySelector('strong') as HTMLElement).innerText, badge: badge?.textContent,
                badgeLines: badge ? new Set(Array.from(range.getClientRects(), rect => Math.round(rect.top))).size : 0,
                badgeBelowName: badge && name ? badge.getBoundingClientRect().top >= name.getBoundingClientRect().bottom - 1 : false,
                width: seat.clientWidth, overflow: Math.max(overflow(seat), badge ? overflow(badge) : 0) };
            });
            const move = node.querySelector('.dw-clock-move > span');
            return { seats, detail: overflow(node), document: document.documentElement.scrollWidth - innerWidth,
              historySingleLine: !!move && getComputedStyle(move).whiteSpace === 'nowrap' };
          });
          await v37ActorEvidence(page, `feedback-details-${width}-${theme}`, sizing);
          expect.soft(Math.max(sizing.detail, sizing.document, ...sizing.seats.map(seat => seat.overflow)),
            `${width}px ${theme} 身份标签和计时角色可见且不越界`).toBeLessThanOrEqual(1);
          const implementationSeat = sizing.seats.find(seat => seat.badge === '实现智能体');
          expect.soft(implementationSeat?.badgeLines,
            `${width}px ${theme} 角色徽标的五个字同一行`).toBe(1);
          if (width === 320) expect.soft(implementationSeat?.badgeBelowName, `${theme} 极窄卡片中徽标换到姓名下方`).toBe(true);
          expect.soft(sizing.historySingleLine, `${width}px ${theme} 历史步骤保持一行`).toBe(true);
        }
      }
    }, { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  }, 20_000);

  it('可信身份贯通反馈提出者、经过、往来、参与人及版本记录，同名真人保持原名', async () => {
    await withDesignBrowser(() => v37ActorWorkspace, async page => {
      await page.clock.setFixedTime(new Date(v37ActorNow));
      await page.goto(browserDesignUrl({ ...v37ActorRecord, fb: v37ActorFeedback.id }));
      await applyFixtureStyles(page, feedbackCss);
      const detail = page.locator('.dw-dl-detail');
      const history = detail.locator('.dw-fl-talk .dw-fl-msg');
      const who = (where: Locator, body: string, target: string) => where.filter({ hasText: body }).locator(target).innerText();
      await history.first().waitFor();
      const feedback = {
        raisedBy: await detail.locator('.dw-fl-by .dw-fl-who').innerText(),
        move: await detail.getByRole('list', { name: '每一步' }).getByRole('listitem').innerText(),
        implementation: await who(history, v37ActorImplMove, '.dw-fl-who'),
        person: await who(history, v37ActorHumanReply, '.dw-fl-who'),
        legacy: await who(history, v37ActorLegacyReply, '.dw-fl-who'),
        design: await who(history, v37ActorDesignReply, '.dw-fl-who'),
        people: await detail.locator('.dw-fl-people .dw-fl-who').allTextContents(),
      };
      await v37ActorEvidence(page, 'feedback-verified-author', feedback);
      expect.soft(feedback.raisedBy, '反馈提出者').toMatch(implementationAdmin);
      expect.soft(feedback.move, '处理步骤').toMatch(implementationAdmin);
      expect.soft(feedback.implementation, '交接往来').toMatch(implementationAdmin);
      expect.soft(feedback.person, '同名真人').toBe('admin');
      expect.soft(feedback.legacy, '缺少身份元数据的旧记录保持原名').toBe('admin');
      expect.soft(feedback.design, '设计名已有角色不重复').toBe('设计智能体');
      expect.soft(feedback.people, '参与人同时区分同名的真人和智能体').toEqual(expect.arrayContaining([expect.stringMatching(implementationAdmin), 'admin', '设计智能体']));

      await page.goto(browserDesignUrl({ ...v37ActorAddress, tab: 'delivery', pane: 'comments' }));
      await applyFixtureStyles(page, feedbackCss);
      const card = page.locator(`[data-thread="f:${v37ActorFeedback.id}"]`);
      await card.getByRole('button', { name: '看经过', exact: true }).click();
      const messages = card.locator('.dw-cv-story .dw-cv-msg');
      const story = { implementation: await who(messages, '请显示交付说明原文。', '.dw-cv-who'),
        person: await who(messages, v37ActorHumanReply, '.dw-cv-who'), legacy: await who(messages, v37ActorLegacyReply, '.dw-cv-who'),
        design: await who(messages, v37ActorDesignReply, '.dw-cv-who') };
      await v37ActorEvidence(page, 'feedback-story-verified-author', story);
      expect.soft(story.implementation, '展开经过中的提出者').toMatch(implementationAdmin);
      expect.soft(story.person, '展开经过中的同名真人').toBe('admin');
      expect.soft(story.legacy, '展开经过中的旧记录保持原名').toBe('admin');
      expect.soft(story.design, '展开经过不重复设计角色').toBe('设计智能体');

      await page.goto(browserDesignUrl(v37ActorAddress));
      await applyFixtureStyles(page, recordCss);
      const related = page.locator(`.dr-thread[data-topic="f:${v37ActorFeedback.id}"] li`);
      const record = { implementation: await who(related, v37ActorImplMove, '.dr-who'),
        person: await who(related, v37ActorHumanReply, '.dr-who'), legacy: await who(related, v37ActorLegacyReply, '.dr-who'),
        design: await who(related, v37ActorDesignReply, '.dr-who') };
      await v37ActorEvidence(page, 'record-verified-author', record);
      expect.soft(record.implementation, '按版本记录中的实现身份').toMatch(implementationAdmin);
      expect.soft(record.person, '按版本记录中的同名真人').toBe('admin');
      expect.soft(record.legacy, '按版本记录中的旧记录保持原名').toBe('admin');
      expect.soft(record.design, '按版本记录不重复设计身份').toBe('设计智能体');
    }, { viewport: { width: 1280, height: 800 } });
  }, 25_000);

  it('记录的反馈数字描述明确，版本最新与未读徽标为中性色，实际标签保持切换', async () => {
    await withDesignBrowser(() => v37ActorWorkspace, async page => {
      await page.clock.setFixedTime(new Date(v37ActorNow));
      await page.goto(browserDesignUrl(v37ActorAddress));
      await applyFixtureStyles(page, recordCss);
      const modes = page.getByRole('tablist', { name: '记录' });
      const feedback = modes.getByRole('tab', { name: '反馈和资料' });
      const rail = page.getByRole('complementary', { name: '最新和进行中' });
      const latestTab = rail.getByRole('tab', { name: /^最新/ });
      const unread = rail.getByText('73 条新', { exact: true });
      const latestBadge = page.locator('.dr-pub').getByText('最新', { exact: true });
      const palette = (tag: Locator) => tag.evaluate(node => {
        const css = getComputedStyle(node);
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        const chroma = (value: string) => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = value;
          ctx.fillRect(0, 0, 1, 1);
          const rgba = ctx.getImageData(0, 0, 1, 1).data;
          const rgb = Array.from(rgba.slice(0, 3));
          return rgba[3] ? Math.max(...rgb) - Math.min(...rgb) : 0;
        };
        return { background: css.backgroundColor, color: css.color, backgroundChroma: chroma(css.backgroundColor),
          textChroma: chroma(css.color), focusable: (node as HTMLElement).tabIndex >= 0, button: node.matches('button,[role=button],a[href]') };
      });
      const styles = { feedback: await feedback.innerText(), latest: await palette(latestBadge), unread: await palette(unread) };
      await v37ActorEvidence(page, 'record-status-badges', styles);
      expect.soft(styles.feedback).toContain('6 条反馈进行中');
      for (const [name, badge] of Object.entries({ latest: styles.latest, unread: styles.unread })) {
        expect.soft(badge.backgroundChroma, `${name} 底色为中性`).toBeLessThanOrEqual(56);
        expect.soft(badge.textChroma, `${name} 前景为中性`).toBeLessThanOrEqual(56);
        expect.soft([badge.focusable, badge.button], `${name} 纯状态标记`).toEqual([false, false]);
      }
      expect(await latestTab.getAttribute('aria-selected')).toBe('true');
      const waiting = rail.getByRole('tab', { name: /^进行中/ });
      await waiting.click();
      expect(await waiting.getAttribute('aria-selected')).toBe('true');
      await latestTab.click();
      expect(await latestTab.getAttribute('aria-selected')).toBe('true');
      await feedback.click();
      await expect.poll(() => new URL(page.url()).searchParams.get('log')).toBe('delivery');
      const deliveryTab = modes.getByRole('tab', { name: '反馈和资料', selected: true });
      const deliveryCount = await deliveryTab.innerText();
      await v37ActorEvidence(page, 'record-delivery-count', { feedback: deliveryCount });
      expect.soft(deliveryCount).toContain('6 条反馈进行中');
      await page.getByRole('tablist', { name: '记录' }).getByRole('tab', { name: '按版本' }).click();
      await page.getByRole('complementary', { name: '最新和进行中' }).waitFor();
    }, { viewport: { width: 1280, height: 800 } });
  }, 25_000);
});
