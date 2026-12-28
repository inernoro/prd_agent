import { createRequire } from 'node:module';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_FRAMEWORK_PROFILES } from '../../src/shared/builtin-framework-profiles.js';
import type { DesignBoardEntry } from '../../src/shared/design-board.js';
import type { DesignEntry, DesignWorkspace } from '../../src/shared/design-workspace.js';
import { FrameworkPreview } from '../../web/src/pages/design-workspace/DesignFrameworkCards.js';
import { DesignLibrary } from '../../web/src/pages/design-workspace/DesignLibrary.js';
import { DesignQuestionView } from '../../web/src/pages/design-workspace/DesignQuestionView.js';

const fromWeb = createRequire(path.resolve('web/package.json'));
const { MemoryRouter } = fromWeb('react-router-dom');

const EMOJI_OR_CIRCLED_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2139}\u{2460}-\u{2473}]/u;

describe('CDS Design Wave 1 borderless surface & data parity guards', () => {
  it('renders authentic 3-system miniature shell wireframes in FrameworkPreview with zero emojis', () => {
    for (const [fwId, expectedArchetype] of [
      ['FW-CDS-UI', 'cds'],
      ['FW-MAP-ADMIN', 'map'],
      ['FW-LLMGW', 'llmgw'],
      ['FW-FIELD-MOBILE', 'mobile'],
    ] as const) {
      const profile = BUILTIN_FRAMEWORK_PROFILES[fwId];
      const html = renderToStaticMarkup(
        createElement(FrameworkPreview, {
          frameworkId: fwId,
          material: {
            tokens: {
              colors: [{ name: 'Primary', light: profile.livePreview.accentHex, dark: profile.livePreview.accentHex }],
              profile,
            },
            rules: '### R-01 Shell\nUse shell.\n### R-05 Borderless\nNo stacked horizontal lines.',
          },
          ruleCount: 12,
        }),
      );
      expect(html).toContain(`data-archetype="${expectedArchetype}"`);
      expect(html).toContain('dw-fwc-mini-svg');
      expect(html).toContain('12 条规则 · 五板齐全');
      expect(EMOJI_OR_CIRCLED_RE.test(html)).toBe(false);
    }

    // Custom framework IDs containing substring "MAP" (such as FW-ROADMAP) must NOT be misclassified as FW-MAP-ADMIN
    const customRoadmapHtml = renderToStaticMarkup(
      createElement(FrameworkPreview, {
        frameworkId: 'FW-ROADMAP',
        material: {
          tokens: { colors: [{ name: 'Brand', light: '#0ea5e9', dark: '#38bdf8' }] },
          rules: '### R-01 Custom\nCustom rule.',
        },
        ruleCount: 3,
      }),
    );
    expect(customRoadmapHtml).toContain('data-archetype="custom"');
  });

  it('keeps unfiled outer-root count identical between left rail and folders view and suppresses redundant default headline', () => {
    const baseVer = {
      version: 1,
      title: '天然未归档设计稿',
      sourceCommit: '0123456789abcdef0123456789abcdef01234567',
      sha256: 'b'.repeat(64),
      prototypeId: 'proto-unfiled-01',
      createdAt: '2026-12-22T10:00:00.000Z',
      publisher: { id: 'admin', label: 'admin' },
      screens: [{ id: 'home', name: '首屏', route: '/design', viewport: 'desktop' as const, themes: ['light' as const], impl: null }],
      acceptance: [],
      rationale: '验证未归档外层根口径一致',
      spec: {},
      tags: ['去横线'],
      decisionIds: [],
      resolves: {},
    };
    const naturalRootDesign: DesignEntry = {
      id: 'DSN-ROOT-NATURAL-1',
      projectId: 'prd-agent',
      reviewRequested: false,
      versions: [baseVer],
      comments: [],
      runs: [],
    };
    const filedDesign: DesignEntry = {
      id: 'DSN-FILED-1',
      projectId: 'prd-agent',
      reviewRequested: false,
      versions: [{ ...baseVer, title: '归档稿件', group: '核心改造' }],
      comments: [],
      runs: [],
    };
    const rootBoard: DesignBoardEntry = {
      id: 'BRD-ROOT-1',
      projectId: 'prd-agent',
      title: '未归档草稿',
      group: '未分组',
      createdAt: '2026-12-23T08:00:00.000Z',
      updatedAt: '2026-12-23T09:00:00.000Z',
      author: { id: 'admin', label: 'admin', kind: 'human' },
      defaultLayout: 'grid',
      deviceHint: '2 张桌面宽屏 HTML · 1440×900',
      frames: [],
    };
    const workspace: DesignWorkspace = {
      projectId: 'prd-agent',
      revision: 1,
      permissions: {
        actorId: 'admin',
        actorLabel: 'admin',
        human: true,
        steward: true,
        read: true,
        write: true,
        propose: true,
        review: true,
        approve: true,
      },
      frameworks: [],
      designs: [naturalRootDesign, filedDesign],
      requirements: [],
    };

    // 1. Default flat overview: unboxed zero-line context caption without repeating total count (3) on view-mode-all or headline
    const defaultHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignLibrary, {
          workspace,
          boards: [rootBoard],
          kindFilter: 'all',
          query: { search: '', group: '', status: '', tag: '', framework: '', system: '', module: '', view: '' },
          onChange: () => {},
          mode: 'cards',
          viewer: { designs: {}, briefs: {} },
          frameworkList: false,
          onFramework: () => {},
          onReview: () => {},
          onLarge: () => {},
        }),
      ),
    );
    expect(defaultHtml).not.toContain('共 3 项');
    expect(defaultHtml).toContain('>全部 · 按更新<');
    expect(defaultHtml).toContain('2 份设计稿 · 1 份草稿');

    // 2. Folders view: redundant headline hidden, and outer-root count in rail (2: naturalRootDesign + rootBoard) matches outer-root section header (2)
    const foldersHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignLibrary, {
          workspace,
          boards: [rootBoard],
          kindFilter: 'all',
          query: { search: '', group: '', status: '', tag: '', framework: '', system: '', module: '', view: 'folders' },
          onChange: () => {},
          mode: 'cards',
          viewer: { designs: {}, briefs: {} },
          frameworkList: false,
          onFramework: () => {},
          onReview: () => {},
          onLarge: () => {},
        }),
      ),
    );
    expect(foldersHtml).not.toContain('data-testid="design-library-headline"');
    expect(foldersHtml).toContain('未归档（外层根）</span><span class="db-rail-count">2</span>');
    expect(foldersHtml).toContain('<h2>未归档（外层根） <small>2</small></h2>');
    // Exclusivity guard: naturalRootDesign is in outer-root, so no duplicate "未分组" folder card may exist
    expect(foldersHtml).not.toContain('data-testid="folder-card-未分组"');
    expect(foldersHtml).toContain('data-testid="folder-card-核心改造"');
    expect(foldersHtml).toContain('<h2>文件夹 <small>1</small></h2>');

    // 3. No-boards workspace stability: switching kindFilter between 'all' and 'design' must NOT shift natural ungrouped designs into/out of outer-root
    const noBoardsAllFolders = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignLibrary, {
          workspace,
          boards: [],
          kindFilter: 'all',
          query: { search: '', group: '', status: '', tag: '', framework: '', system: '', module: '', view: 'folders' },
          onChange: () => {},
          mode: 'cards',
          viewer: { designs: {}, briefs: {} },
          frameworkList: false,
          onFramework: () => {},
          onReview: () => {},
          onLarge: () => {},
        }),
      ),
    );
    const noBoardsDesignOnlyFolders = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignLibrary, {
          workspace,
          boards: [],
          kindFilter: 'design',
          query: { search: '', group: '', status: '', tag: '', framework: '', system: '', module: '', view: 'folders' },
          onChange: () => {},
          mode: 'cards',
          viewer: { designs: {}, briefs: {} },
          frameworkList: false,
          onFramework: () => {},
          onReview: () => {},
          onLarge: () => {},
        }),
      ),
    );
    expect(noBoardsAllFolders).toContain('data-testid="folder-card-未分组"');
    expect(noBoardsDesignOnlyFolders).toContain('data-testid="folder-card-未分组"');
    expect(noBoardsDesignOnlyFolders).not.toContain('data-testid="section-outer-root-items"');
  });

  it('aligns DesignQuestionView acceptance method count with rendered non-zero plan rows', () => {
    const version = {
      version: 1,
      title: '正式验收口径对齐测试稿',
      sourceCommit: '0123456789abcdef0123456789abcdef01234567',
      sha256: 'c'.repeat(64),
      prototypeId: 'proto-acc-01',
      createdAt: '2026-12-23T10:00:00.000Z',
      publisher: { id: 'admin', label: 'admin' },
      screens: [{ id: 's1', name: '主页', route: '/design', viewport: 'desktop' as const, themes: ['light' as const], impl: '/design' }],
      acceptance: [{ id: 'A-01', how: 'measure' as const, screenId: 's1', slots: ['desktop-light' as const], rule: '首屏标题可见', expected: '检查：标题可见' }],
      questions: [
        { id: 'Q-1', wayId: 'smoke', screenId: 's1', title: '主页能打开', how: '自动打开核对', expected: '无白屏' },
        { id: 'Q-2', wayId: 'visual', screenId: 's1', title: '双主题可读', how: '截图比对', expected: '对比度达标' },
      ],
      methods: [
        { id: 'smoke', name: '冒烟检查', ask: '页面能不能打开', what: '基础可达', how: ['打开页面'], pass: '200 无报错', who: '机器', make: '自动生成', enabled: true, questionCount: 1 },
        { id: 'visual', name: '视觉对照', ask: '和设计稿一致吗', what: '像素与布局', how: ['比对截图'], pass: '无偏差', who: '机器+人工', make: '自动生成', enabled: true, questionCount: 1 },
        { id: 'history', name: '历史易错', ask: '老毛病有没有复发', what: '历史回归项', how: ['回放历史缺陷'], pass: '零复发', who: '机器', make: '缺陷库关联', enabled: true, questionCount: 0 },
      ],
      rationale: '测试零关联项说明',
      spec: {},
      tags: [],
      decisionIds: [],
      resolves: {},
    };
    const entry: DesignEntry = {
      id: 'DSN-ACC-COUNT-1',
      projectId: 'prd-agent',
      reviewRequested: false,
      frozen: 1,
      versions: [version],
      comments: [],
      runs: [],
    };
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignQuestionView, {
          entry,
          version,
          busy: false,
          startAllowed: true,
          onStart: () => {},
          openCompare: () => {},
        }),
      ),
    );
    expect(html).toContain('已启用 2 种验收方式（历史易错本版无关联项，免检）。');
    const renderedRows = (html.match(/<li><strong>/g) ?? []).length;
    expect(renderedRows).toBe(2);
    expect(EMOJI_OR_CIRCLED_RE.test(html)).toBe(false);
  });

  it('renders single-chevron borderless select shell for toolbar status selector without double-arrow artifacts', () => {
    const workspace: DesignWorkspace = {
      projectId: 'prd-agent',
      designs: [],
      boards: [],
      requirements: [],
      frameworks: [],
      stewards: [],
      teamGroups: [],
      libraryOrganization: { folderAliases: {}, dismissedFolders: [] },
      permissions: { actorId: 'admin', read: true, write: true, review: true, approve: true, steward: true, human: true },
    };
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignLibrary, {
          workspace,
          mode: 'cards',
          query: { search: '', group: '', status: '', tag: '', framework: '', system: '', module: '', view: '', focus: '' },
          onChange: () => {},
          onOpenDesign: () => {},
        }),
      ),
    );
    expect(html).toContain('dw-select-shell dw-library-select-shell');
    expect(html).toContain('dw-select-shell-arrow');
    expect(html).toContain('aria-label="状态"');
    expect(html).not.toContain('▼');
    expect(EMOJI_OR_CIRCLED_RE.test(html)).toBe(false);
  });
});
