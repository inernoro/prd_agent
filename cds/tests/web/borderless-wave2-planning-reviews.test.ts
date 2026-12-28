import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium, type Browser } from 'playwright';
import { afterAll, describe, expect, it } from 'vitest';
import type { PlanningBoard } from '../../src/shared/engineering-planning.js';
import { PlanningTimelineLanes, useTimelineModel } from '../../web/src/pages/engineering-planning/PlanningTimelineLanes.js';
import { parseStrikethroughSegments, stripStrikethroughSyntax } from '../../web/src/pages/engineering-planning/planning-ui.js';
import { ReviewTaskList } from '../../web/src/pages/CodeReviewsPage.js';
import { FindingDetail } from '../../web/src/pages/code-reviews/ReviewReportReader.js';
import { ReviewPagination } from '../../web/src/pages/code-reviews/ReviewUi.js';

const { MemoryRouter } = createRequire(path.resolve('web/package.json'))('react-router-dom');
const EMOJI_OR_CIRCLED_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2139}\u{2460}-\u{2473}]/u;

let sharedBrowser: Promise<Browser> | undefined;
afterAll(async () => {
  await sharedBrowser?.then(b => b.close());
});

function getBrowser() {
  return (sharedBrowser ??= chromium.launch({
    headless: true,
    ...(process.env.CDS_CHROMIUM_PATH ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' }),
  }));
}

function TimelineHarness({
  board,
  unpaidTotal,
  focus = '',
  demo = false,
}: {
  board: PlanningBoard;
  unpaidTotal?: number;
  focus?: string;
  demo?: boolean;
}) {
  const model = useTimelineModel(board);
  return createElement(PlanningTimelineLanes, {
    data: board,
    model,
    weeks: 8,
    unpaidTotal,
    focus,
    onWeeks: () => undefined,
    onFocus: () => undefined,
    onOpenUnscheduledDebts: demo ? undefined : () => undefined,
    canOpenDetail: kind => !demo || kind === 'decision',
    onSelect: () => undefined,
  });
}

describe('CDS Wave 2 borderless surface & data parity guards (Engineering Planning & Code Reviews)', () => {
  const today = '2026-12-23';
  const createdAt = '2026-12-10T09:00:00+08:00';
  const source = { type: 'manual', ref: 'wave2-fixture' } as const;
  const board: PlanningBoard = {
    projectId: 'prd-agent',
    today,
    protocolVersion: 1,
    permissions: ['read', 'write', 'approve'],
    pendingReviewCount: 1,
    decisions: [
      {
        id: 'ADR-001',
        projectId: 'prd-agent',
        version: 1,
        title: 'CDS 公共表面无横线规范',
        status: 'accepted',
        createdAt,
        updatedAt: createdAt,
        source,
      },
    ],
    plans: [
      {
        id: 'PLN-001',
        projectId: 'prd-agent',
        version: 1,
        title: '分波次落地无横线表面',
        decisionId: 'ADR-001',
        startAt: '2026-12-15',
        dueAt: '2027-01-12',
        createdAt,
        updatedAt: createdAt,
        source,
        steps: [{ id: 's1', kind: 'task', title: '完成第 2 波改造', status: 'doing', dueAt: '2027-01-08' }],
      },
    ],
    proposals: [
      {
        id: 'PRP-001',
        projectId: 'prd-agent',
        kind: 'debt',
        status: 'pending',
        createdAt,
        author: { kind: 'agent', id: 'agent-1', label: '规划巡检智能体' },
        source,
        draft: { title: '清理历史冗余横线样式', priority: 'mid' },
      },
      {
        id: 'PRP-decision', projectId: 'prd-agent', kind: 'decision', status: 'pending',
        version: 1, createdAt, updatedAt: createdAt, source,
        author: { kind: 'agent', id: 'agent-1', label: '规划巡检智能体' },
        draft: { title: '由成员在对话之外单独确认的记录' },
      },
    ],
    events: [],
    timeline: {
      debts: [
        {
          id: 'DEBT-SCHED-1',
          title: '按期收敛时间轴竖网格线',
          status: 'in_progress',
          priority: 'high',
          createdAt,
          updatedAt: createdAt,
          discoveredAt: '2026-12-16',
          dueAt: '2027-01-10',
        },
        {
          id: 'DEBT-PAID-1',
          title: '~~看板不可拖拽改状态~~',
          status: 'repaid',
          priority: 'mid',
          createdAt,
          updatedAt: '2026-12-22T10:00:00+08:00',
          discoveredAt: '2026-12-18',
          closedAt: '2026-12-22',
        },
        {
          id: 'DEBT-DROP-1',
          title: '~~不再需要的历史兼容方案~~',
          status: 'dropped',
          priority: 'low',
          createdAt,
          updatedAt: '2026-12-21T10:00:00+08:00',
          discoveredAt: '2026-12-17',
          closedAt: '2026-12-21',
        },
        {
          id: 'DEBT-DEFER-1',
          title: '已暂缓并约定回看日期的债务',
          status: 'deferred',
          priority: 'mid',
          createdAt,
          updatedAt: createdAt,
          discoveredAt: '2026-12-17',
          reviewAt: '2027-01-09',
        },
        {
          id: 'DEBT-BACKLOG-1',
          title: '历史导入未排期积压项 A（含批量回看日但状态仍为 open）',
          status: 'open',
          priority: 'low',
          createdAt,
          updatedAt: createdAt,
          discoveredAt: '2026-12-12',
          reviewAt: '2027-02-01',
        },
        {
          id: 'DEBT-BACKLOG-2',
          title: '历史导入未排期积压项 B',
          status: 'open',
          priority: 'low',
          createdAt,
          updatedAt: createdAt,
          discoveredAt: '2026-12-13',
        },
      ],
      debtEvents: [],
    },
  };

  it('aligns attention count with pending proposals, explains debt unpaid/closed counts, and folds unscheduled backlog debts out of Gantt bars', () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(TimelineHarness, { board, unpaidTotal: 1555 })));

    // 待处理数只含可在看板确认的计划和债务，决策提案不进入工作队列。
    expect(html).toContain('<h2>待你处理 <small>1</small></h2>');
    expect(html).not.toContain('要关注 <small>0</small>');
    expect(html).toMatch(/<button type="button">[\s\S]*1 条提议等确认，在「看板」里处理[\s\S]*<\/button>/);

    // 2. Debt lane gutter avoids repeating the top-bar 1,555 count and shows concise closed count
    expect(html).not.toContain('1,555 未还');
    expect(html).toContain('已结 2');

    // 3. Scheduled, explicitly deferred-with-review, & recent closed debts render on .pt-track,
    //    settled Markdown strikethrough renders semantic <del> instead of raw ~~ syntax,
    //    closed debts preserve their actual state (已还 vs 已放弃) instead of conflating all as 已结,
    //    while unscheduled open debts fold into compact .pt-backlog without repeating open counts
    expect(html).toContain('data-key="debt:DEBT-SCHED-1"');
    expect(html).toContain('data-key="debt:DEBT-PAID-1"');
    expect(html).toContain('data-key="debt:DEBT-DROP-1"');
    expect(html).toContain('<del class="pt-del">看板不可拖拽改状态</del>');
    expect(html).not.toContain('~~看板不可拖拽改状态~~');
    expect(html).toContain('<span class="pt-settled-badge">已还</span>');
    expect(html).toContain('<span class="pt-settled-badge">已放弃</span>');
    expect(html).toContain('data-key="debt:DEBT-DEFER-1"');
    expect(html).not.toContain('data-key="debt:DEBT-BACKLOG-1"');
    expect(html).not.toContain('data-key="debt:DEBT-BACKLOG-2"');
    expect(html).toContain('aria-label="未排期积压债务"');
    expect(html).toContain('未排期积压债务（已折叠，不铺满时间轴）');
    expect(html).toContain('前往债务分支查看全部');
    expect(EMOJI_OR_CIRCLED_RE.test(html)).toBe(false);

    // 4. Demo / read-only mode (no onOpenUnscheduledDebts) omits the debts jump button,
    //    and focusing a folded backlog debt promotes it onto .pt-track and opens its timeline Detail card
    const demoFocusedHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(TimelineHarness, {
          board,
          unpaidTotal: 1555,
          focus: 'debt:DEBT-BACKLOG-1',
          demo: true,
        }),
      ),
    );
    expect(demoFocusedHtml).not.toContain('前往债务分支查看全部');
    expect(demoFocusedHtml).not.toContain('打开详情');
    expect(demoFocusedHtml).toContain('data-key="debt:DEBT-BACKLOG-1"');
    expect(demoFocusedHtml).toContain('aria-label="DEBT-BACKLOG-1 的因果和关联"');

    // 5. When >5 unlinked closed debts exist in range, focusing a previewed closed debt keeps the 3-bar preview stable without reshuffling
    const manyClosedBoard: PlanningBoard = {
      ...board,
      timeline: {
        ...board.timeline,
        debts: [
          ...board.timeline.debts,
          ...([2, 3, 4, 5, 6] as const).map(n => ({
            id: `DEBT-PAID-${n}`,
            title: `历史还清记录 ${n}`,
            status: 'repaid' as const,
            priority: 'low' as const,
            createdAt,
            updatedAt: createdAt,
            discoveredAt: '2026-12-10',
            closedAt: `2026-12-${22 - n}`,
          })),
        ],
      },
    };
    const closedDefaultHtml = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(TimelineHarness, { board: manyClosedBoard })));
    expect(closedDefaultHtml).toContain('展开其余 4 笔已结记录');
    expect(closedDefaultHtml).toContain('data-key="debt:DEBT-PAID-1"');
    expect(closedDefaultHtml).not.toContain('data-key="debt:DEBT-PAID-4"');

    const closedFocusPreviewHtml = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(TimelineHarness, { board: manyClosedBoard, focus: 'debt:DEBT-PAID-1' })),
    );
    expect(closedFocusPreviewHtml).toContain('展开其余 4 笔已结记录');
    expect(closedFocusPreviewHtml).not.toContain('data-key="debt:DEBT-PAID-4"');

    const closedFocusHiddenHtml = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(TimelineHarness, { board: manyClosedBoard, focus: 'debt:DEBT-PAID-5' })),
    );
    expect(closedFocusHiddenHtml).toContain('data-key="debt:DEBT-PAID-5"');
    expect(closedFocusHiddenHtml).toContain('展开其余 3 笔已结记录');
  });

  it('displays today date inside mobile WeekList whether or not the current week has scheduled items', () => {
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        matchMedia: () => ({
          matches: true,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }),
      },
    });
    try {
      const withThisWeekBoard: PlanningBoard = {
        ...board,
        decisions: [
          ...board.decisions,
          {
            id: 'ADR-THIS-WEEK',
            projectId: 'prd-agent',
            version: 1,
            title: '本周新决策',
            status: 'proposed',
            createdAt: '2026-12-22T09:00:00+08:00',
            updatedAt: '2026-12-22T09:00:00+08:00',
            source,
          },
        ],
      };
      const withThisWeekHtml = renderToStaticMarkup(
        createElement(MemoryRouter, null, createElement(TimelineHarness, { board: withThisWeekBoard, unpaidTotal: 1555 })),
      );
      expect(withThisWeekHtml).toContain('本周 · 今天 12月23日');
      expect(withThisWeekHtml).not.toContain('pt-weeklist-today');

      const earlierWeeksOnlyHtml = renderToStaticMarkup(
        createElement(MemoryRouter, null, createElement(TimelineHarness, { board, unpaidTotal: 1555 })),
      );
      expect(earlierWeeksOnlyHtml).toContain('class="pt-weeklist-today">今天 12月23日</p>');

      const emptyTimelineBoard: PlanningBoard = {
        ...board,
        decisions: [],
        plans: [],
        timeline: { debts: [], debtEvents: [] },
      };
      const withoutThisWeekHtml = renderToStaticMarkup(
        createElement(MemoryRouter, null, createElement(TimelineHarness, { board: emptyTimelineBoard })),
      );
      expect(withoutThisWeekHtml).toContain('class="pt-weeklist-today">今天 12月23日</p>');
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
    }
  });

  it('parses Markdown ~~strikethrough~~ segments across plain, full, partial, and unmatched titles', () => {
    expect(parseStrikethroughSegments('普通未结债务标题')).toEqual([{ text: '普通未结债务标题', struck: false }]);
    expect(parseStrikethroughSegments('~~看板不可拖拽改状态~~')).toEqual([{ text: '看板不可拖拽改状态', struck: true }]);
    expect(parseStrikethroughSegments('前缀 ~~旧方案~~ 后缀')).toEqual([
      { text: '前缀 ', struck: false },
      { text: '旧方案', struck: true },
      { text: ' 后缀', struck: false },
    ]);
    expect(parseStrikethroughSegments('未闭合 ~~ 保持原样')).toEqual([{ text: '未闭合 ~~ 保持原样', struck: false }]);
    expect(stripStrikethroughSyntax('前缀 ~~旧方案~~ 后缀')).toBe('前缀 旧方案 后缀');
  });

  it('suppresses mechanical single-page ReviewPagination footers while preserving multi-page and out-of-range pagination', () => {
    const singleRowHtml = renderToStaticMarkup(
      createElement(ReviewPagination, { offset: 0, limit: 10, total: 1, onOffset: () => undefined }),
    );
    const singleIssuePageHtml = renderToStaticMarkup(
      createElement(ReviewPagination, { offset: 0, limit: 10, total: 7, noun: '项问题', onOffset: () => undefined }),
    );
    expect(singleRowHtml).toBe('');
    expect(singleIssuePageHtml).toBe('');

    const multiPageHtml = renderToStaticMarkup(
      createElement(ReviewPagination, { offset: 0, limit: 10, total: 525, onOffset: () => undefined }),
    );
    expect(multiPageHtml).toContain('第 1–10 条，共 525 条');
    expect(multiPageHtml).toContain('aria-label="任务分页"');
    expect(EMOJI_OR_CIRCLED_RE.test(multiPageHtml)).toBe(false);

    const outOfRangeHtml = renderToStaticMarkup(
      createElement(ReviewPagination, { offset: 20, limit: 10, total: 5, onOffset: () => undefined }),
    );
    expect(outOfRangeHtml).toContain('当前页无记录，共 5 条');
  });

  it('verifies zero horizontal borders, single-line 375px mobile dates, and zero horizontal overflow across light & dark themes', async () => {
    const cssFiles = [
      'web/src/index.css',
      'web/src/styles/cds-borderless-surface.css',
      'web/src/pages/engineering-planning/planning.css',
      'web/src/pages/engineering-planning/planning-workspace-layout.css',
      'web/src/pages/engineering-planning/planning-shell.css',
      'web/src/pages/engineering-planning/planning-timeline.css',
      'web/src/pages/code-reviews/review-design.css',
    ];
    const rawCss = (await Promise.all(cssFiles.map(file => readFile(path.resolve(file), 'utf-8'))))
      .join('\n')
      .replace(/@tailwind\s+\w+;/g, '');

    const timelineMarkup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(TimelineHarness, { board, unpaidTotal: 1555 })));
    const reviewListMarkup = renderToStaticMarkup(
      createElement(ReviewTaskList, {
        items: [
          {
            id: 'rev-1',
            projectId: 'prd-agent',
            title: 'stsmk-closeout1110-固定快照与目录',
            sourceType: 'cds',
            sourceName: 'main',
            branchName: 'main',
            commitSha: '90e4c4096656',
            status: 'completed',
            reportId: 'rep-1',
            phase: '审查已完成',
            progress: { totalFiles: 48, scannedFiles: 48 },
            findingsSummary: { critical: 0, high: 2, medium: 3, low: 2, info: 0 },
            createdAt: '2026-12-23T08:00:00Z',
            updatedAt: '2026-12-23T08:05:00Z',
            delivery: { status: 'not_requested' },
          },
        ],
        selectedId: '',
        projectName: () => 'MAP平台',
        onSelect: () => undefined,
      }),
    );
    const findingMarkup = renderToStaticMarkup(
      createElement(FindingDetail, {
        position: 1,
        total: 7,
        finding: {
          index: 0,
          id: 'F-01',
          title: '未排期债务渲染长令牌边界校验',
          filePath: 'cds/web/src/pages/engineering-planning/PlanningTimelineLanes.tsx',
          line: 142,
          category: 'quality',
          severity: 'medium',
          message: '检查 375px 窄屏下的网格最小宽度约束。',
          codeSnippet: 'grid-template-columns: max-content auto minmax(0, 1fr);',
          suggestion: '保持 minmax(0, 1fr) 与 overflow-wrap: anywhere。',
          tool: 'CDS Audit',
          verified: false,
        },
      }),
    );

    const mobileWeekListHtml = `
      <div class="cds-workspace ep-workspace">
        <div class="ep-contextbar"><p class="ep-cause"><span>没有逾期、待定或一周内到期的事</span></p></div>
        <div class="pt-weeklist-wrap">
          <ol class="pt-weeklist">
            <li>
              <h3>12月14日 那周</h3>
              <ul>
                <li>
                  <button type="button">
                    <time datetime="2026-12-20">12月20日</time>
                    <span class="pt-lane-tag" data-lane="debt">债务</span>
                    <span class="pt-weeklist-text"><b>DEBT-20261220</b> cds/web/src/pages/engineering-planning/very_long_unbroken_identifier_token_for_375px_mobile_overflow_guard.tsx<small>记下</small></span>
                  </button>
                </li>
              </ul>
            </li>
          </ol>
        </div>
      </div>
    `;

    const browser = await getBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.setContent(`<!doctype html><html data-theme="light"><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;}${rawCss}</style></head><body>
        <main class="cds-workspace ep-workspace">${timelineMarkup}</main>
        <section class="cr-ui"><div class="cr-surface cr-list-surface">${reviewListMarkup}</div><div class="cr-tabs"><button aria-selected="true">问题 <small>7</small></button><button aria-selected="false">原始报告</button></div><div class="cr-report-grid"><aside class="cr-surface cr-issue-nav"><div class="cr-issue-filters"><select class="cr-input"><option>全部程度 · 7</option></select><input class="cr-input" value="" /></div></aside>${findingMarkup}</div></section>
      </body></html>`);

      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate(t => {
          document.documentElement.dataset.theme = t;
          document.documentElement.classList.toggle('dark', t === 'dark');
        }, theme);

        const desktopStyles = await page.evaluate(() => {
          const borderBottom = (sel: string) => {
            const el = document.querySelector(sel);
            return el ? getComputedStyle(el).borderBottomWidth : null;
          };
          const bgImage = (sel: string) => {
            const el = document.querySelector(sel);
            return el ? getComputedStyle(el).backgroundImage : null;
          };
          const debtLane = document.querySelector<HTMLElement>('.pt-lane[data-lane="debt"]')!;
          const planLane = document.querySelector<HTMLElement>('.pt-lane[data-lane="plan"]')!;
          const debtTrack = debtLane.querySelector<HTMLElement>('.pt-track')!;
          const debtBacklog = debtLane.querySelector<HTMLElement>('.pt-backlog')!;
          const debtTrackBox = debtTrack.getBoundingClientRect();
          const debtBacklogBox = debtBacklog.getBoundingClientRect();
          const debtLaneBox = debtLane.getBoundingClientRect();
          const planLaneBox = planLane.getBoundingClientRect();
          const todayLabel = document.querySelector<HTMLElement>('.pt-today-label')!;
          const todayBox = todayLabel.getBoundingClientRect();
          const weekTickTops = Array.from(document.querySelectorAll<HTMLElement>('.pt-weeks > span'), s => {
            const range = document.createRange();
            range.selectNodeContents(s);
            return range.getBoundingClientRect().top;
          });
          const minTickTop = Math.min(...weekTickTops);
          const maxDebtLiBottom = Math.max(
            ...Array.from(debtTrack.querySelectorAll<HTMLElement>('li'), li => li.getBoundingClientRect().bottom),
          );
          return {
            ptAxisBottom: borderBottom('.pt-axis'),
            ptLaneBottom: borderBottom('.pt-lane'),
            ptTrackGrid: bgImage('.pt-track'),
            crTableHeadBottom: borderBottom('.cr-table-head'),
            crTaskRowBottom: borderBottom('.cr-task-row'),
            crTabsBottom: borderBottom('.cr-tabs'),
            crIssueFiltersBottom: borderBottom('.cr-issue-filters'),
            crFindingHeaderBottom: borderBottom('.cr-finding-header'),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            debtTrackHeight: debtTrackBox.height,
            backlogBelowTrack: debtBacklogBox.top >= debtTrackBox.bottom - 1,
            debtLisInsideTrack: maxDebtLiBottom <= debtTrackBox.bottom + 1,
            planLaneBelowDebtLane: planLaneBox.top >= debtLaneBox.bottom - 1,
            todayAboveWeekTicks: todayBox.bottom <= minTickTop + 1,
          };
        });

        expect(desktopStyles.ptAxisBottom, `${theme} .pt-axis border-bottom`).toBe('0px');
        expect(desktopStyles.ptLaneBottom, `${theme} .pt-lane border-bottom`).toBe('0px');
        expect(desktopStyles.ptTrackGrid, `${theme} .pt-track vertical grid`).toBe('none');
        expect(desktopStyles.crTableHeadBottom, `${theme} .cr-table-head border-bottom`).toBe('0px');
        expect(desktopStyles.crTaskRowBottom, `${theme} .cr-task-row border-bottom`).toBe('0px');
        expect(desktopStyles.crTabsBottom, `${theme} .cr-tabs border-bottom`).toBe('0px');
        expect(desktopStyles.crIssueFiltersBottom, `${theme} .cr-issue-filters border-bottom`).toBe('0px');
        expect(desktopStyles.crFindingHeaderBottom, `${theme} .cr-finding-header border-bottom`).toBe('0px');
        expect(desktopStyles.overflow, `${theme} 1440px overflow`).toBeLessThanOrEqual(1);
        expect(desktopStyles.debtTrackHeight, `${theme} .pt-track must not collapse to 0px inside flex-col .pt-lane-main`).toBeGreaterThanOrEqual(72);
        expect(desktopStyles.backlogBelowTrack, `${theme} .pt-backlog must stack below .pt-track without overlapping`).toBe(true);
        expect(desktopStyles.debtLisInsideTrack, `${theme} absolute debt bars must stay inside .pt-track`).toBe(true);
        expect(desktopStyles.planLaneBelowDebtLane, `${theme} plan lane must sit cleanly below debt lane`).toBe(true);
        expect(desktopStyles.todayAboveWeekTicks, `${theme} .pt-today-label must sit cleanly above week tick text`).toBe(true);
      }

      // 375x812 mobile check: single-line "12月20日" and zero horizontal overflow with long unbroken tokens
      await page.setViewportSize({ width: 375, height: 812 });
      await page.setContent(`<!doctype html><html data-theme="light"><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;box-sizing:border-box;}*,*::before,*::after{box-sizing:border-box;}${rawCss}</style></head><body>${mobileWeekListHtml}</body></html>`);
      const mobileMetrics = await page.evaluate(() => {
        const time = document.querySelector<HTMLElement>('.pt-weeklist time')!;
        const button = document.querySelector<HTMLElement>('.pt-weeklist li button')!;
        const contextBar = document.querySelector<HTMLElement>('.ep-contextbar')!;
        const range = document.createRange();
        range.selectNodeContents(time);
        const lineCount = new Set(Array.from(range.getClientRects(), r => Math.round(r.top))).size;
        return {
          docWidth: document.documentElement.scrollWidth,
          winWidth: window.innerWidth,
          timeLineCount: lineCount,
          buttonRight: button.getBoundingClientRect().right,
          buttonHeight: button.getBoundingClientRect().height,
          contextBorderBottom: getComputedStyle(contextBar).borderBottomWidth,
        };
      });
      expect(mobileMetrics.docWidth).toBeLessThanOrEqual(mobileMetrics.winWidth + 1);
      expect(mobileMetrics.buttonRight).toBeLessThanOrEqual(375 + 1);
      expect(mobileMetrics.timeLineCount, '12月20日 must stay on a single line without wrapping 日').toBe(1);
      expect(mobileMetrics.buttonHeight, 'mobile touch row >= 44px').toBeGreaterThanOrEqual(44);
      expect(mobileMetrics.contextBorderBottom).toBe('0px');
    } finally {
      await page.close();
    }
  }, 20_000);
});
