import { createRequire } from 'node:module';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesignBoardEntry } from '../../src/shared/design-board.js';
import type { DesignWorkspace } from '../../src/shared/design-workspace.js';

const fromWeb = createRequire(path.resolve('web/package.json'));
const { MemoryRouter } = fromWeb('react-router-dom');

vi.mock('../../web/src/pages/engineering-planning/planning-ui', async () => {
  const actual = await vi.importActual<typeof import('../../web/src/pages/engineering-planning/planning-ui')>(
    '../../web/src/pages/engineering-planning/planning-ui',
  );
  return { ...actual, usePlanningRead: vi.fn() };
});

import { usePlanningRead } from '../../web/src/pages/engineering-planning/planning-ui';
import { DesignWorkspacePage } from '../../web/src/pages/DesignWorkspacePage';
import { preloadDesignPanels } from '../../web/src/pages/design-workspace/DesignPanels';

beforeAll(async () => { await preloadDesignPanels(); });

const projectId = 'prd-agent';

const baseSummaryWorkspace: DesignWorkspace = {
  projectId,
  revision: 4,
  permissions: {
    actorId: 'basic:admin',
    read: true,
    write: true,
    review: true,
    feedback: true,
    implementation: true,
    steward: true,
  },
  designs: [],
  frameworks: [],
  requirements: [],
  ways: [],
};

const fullBoardFixture: DesignBoardEntry = {
  id: 'BRD-03BDE2',
  projectId,
  revision: 12,
  title: 'LLMGW 模型网关控制台多画面方案',
  createdAt: '2026-12-18T10:00:00.000Z',
  updatedAt: '2026-12-18T12:00:00.000Z',
  author: { id: 'basic:admin', label: '管理员' },
  visibility: 'team',
  defaultLayout: 'row',
  deviceHint: '2 张桌面宽屏 HTML · 1280×800',
  frames: [
    {
      id: 'frame-2-1b',
      code: '1b',
      title: 'A2 · 概览',
      file: 'v2-1b-overview.html',
      x: 40,
      y: 40,
      width: 1280,
      height: 800,
      html: '<!doctype html><html><body><main>OVERVIEW_REAL_HTML</main></body></html>',
    },
    {
      id: 'frame-6-1e',
      code: '1e',
      title: 'A3 · 上游模型 · 详情',
      file: 'v3-1e-models-detail.html',
      x: 1360,
      y: 40,
      width: 1280,
      height: 800,
      html: '<!doctype html><html><body><aside class="fw-sidebar"><a class="fw-nav-item" href="#"><span>公开模型</span></a></aside><main>FRAME_1E_REAL_HTML</main></body></html>',
    },
  ],
};

const summaryBoardFixture: DesignBoardEntry = {
  ...fullBoardFixture,
  frames: fullBoardFixture.frames.map(f => ({ ...f, html: '', htmlOmitted: true })),
};

function renderAtUrl(
  url: string,
  responder: (endpoint: string | null) => { loading: boolean; data?: unknown; error?: string },
): { html: string; requestedEndpoints: string[] } {
  vi.stubGlobal('document', { documentElement: { dataset: { theme: 'light' } } });
  const requestedEndpoints: string[] = [];
  vi.mocked(usePlanningRead).mockImplementation(endpoint => {
    if (endpoint) requestedEndpoints.push(endpoint);
    return responder(endpoint) as never;
  });
  const report = console.error;
  const serverWarning = vi.spyOn(console, 'error').mockImplementation((message: unknown, ...args: unknown[]) => {
    if (typeof message !== 'string' || !message.startsWith('Warning: useLayoutEffect does nothing on the server')) {
      report(message, ...args);
    }
  });
  try {
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: [url] }, createElement(DesignWorkspacePage)),
    );
    return { html, requestedEndpoints };
  } finally {
    serverWarning.mockRestore();
  }
}

describe('设计草稿深链（?board= 与 ?draft=）与 Present 演示页刷新防闪回列表回归测试', () => {
  it('普通设计库才请求卡片投影，详情、框架和画板保留独立数据', () => {
    const library = '/api/projects/prd-agent/design?view=summary&projection=library&acceptance=detail';
    const requested = (query: string) => renderAtUrl('/design?project=prd-agent' + query, () => ({ loading: true })).requestedEndpoints;
    expect(requested('')).toContain(library);
    expect(requested('&view=library&mode=list')).toContain(library);
    for (const param of ['framework=fw', 'board=board', 'view=ways', 'view=frameworks', 'brief=req', 'mode=canvas', 'full=1']) {
      expect(requested('&' + param)).toContain('/api/projects/prd-agent/design?view=summary');
    }
    expect(requested('&design=design-a')).not.toContain(library);
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Present 模式深链刷新全阶段（首帧并行直读 -> summary 就绪 -> 摘要画板到达 -> 完整 HTML 就绪）均不闪回《设计》列表页', () => {
    const presentUrl = '/design?project=prd-agent&board=BRD-03BDE2&mode=present&frame=1e';

    // Stage 1: Frame 0 initial mount (projects + summary + boardDetail all loading in parallel)
    const stage1 = renderAtUrl(presentUrl, () => ({ loading: true }));
    expect(stage1.requestedEndpoints).toContain('/api/projects/prd-agent/design?view=summary');
    expect(stage1.requestedEndpoints).toContain('/api/projects/prd-agent/design/boards/BRD-03BDE2');
    expect(stage1.html).toContain('data-testid="board-present-loading-shell"');
    expect(stage1.html).toContain('BRD-03BDE2 · 1e');
    expect(stage1.html).not.toContain('等你处理');
    expect(stage1.html).not.toContain('最近更新');
    expect(stage1.html).not.toContain('open-new-board-btn');

    // Stage 2: Workspace ?view=summary resolved (boards omitted), while /boards?view=summary and /boards/BRD-03BDE2 are still loading
    const stage2 = renderAtUrl(presentUrl, endpoint => {
      if (endpoint === '/api/projects?view=workspace-picker') {
        return { loading: false, data: { projects: [{ id: projectId, name: 'MAP 平台' }] } };
      }
      if (endpoint === '/api/projects/prd-agent/design?view=summary') {
        return { loading: false, data: baseSummaryWorkspace };
      }
      return { loading: true };
    });
    expect(stage2.requestedEndpoints).toContain('/api/projects/prd-agent/design/boards?view=summary');
    expect(stage2.requestedEndpoints).not.toContain('/api/projects/prd-agent/design/boards');
    expect(stage2.html).toContain('data-testid="board-present-loading-shell"');
    expect(stage2.html).not.toContain('等你处理');
    expect(stage2.html).not.toContain('最近更新');
    expect(stage2.html).not.toContain('open-new-board-btn');

    // Stage 3: /boards?view=summary arrived with htmlOmitted: true, while /boards/BRD-03BDE2 full HTML is still downloading
    const stage3 = renderAtUrl(presentUrl, endpoint => {
      if (endpoint === '/api/projects?view=workspace-picker') {
        return { loading: false, data: { projects: [{ id: projectId, name: 'MAP 平台' }] } };
      }
      if (endpoint === '/api/projects/prd-agent/design?view=summary') {
        return { loading: false, data: baseSummaryWorkspace };
      }
      if (endpoint === '/api/projects/prd-agent/design/boards?view=summary') {
        return { loading: false, data: { projectId, boards: [summaryBoardFixture] } };
      }
      return { loading: true };
    });
    expect(stage3.html).toContain('data-testid="board-present-loading-shell"');
    expect(stage3.html).not.toContain('便携画框文件');
    expect(stage3.html).not.toContain('等你处理');

    // Stage 4: /boards/BRD-03BDE2 full HTML arrives -> renders Present stage directly on frame 1e with runtime bridge
    const stage4 = renderAtUrl(presentUrl, endpoint => {
      if (endpoint === '/api/projects?view=workspace-picker') {
        return { loading: false, data: { projects: [{ id: projectId, name: 'MAP 平台' }] } };
      }
      if (endpoint === '/api/projects/prd-agent/design?view=summary') {
        return { loading: false, data: baseSummaryWorkspace };
      }
      if (endpoint === '/api/projects/prd-agent/design/boards?view=summary') {
        return { loading: false, data: { projectId, boards: [summaryBoardFixture] } };
      }
      if (endpoint === '/api/projects/prd-agent/design/boards/BRD-03BDE2') {
        return { loading: false, data: { projectId, board: fullBoardFixture } };
      }
      return { loading: false };
    });
    expect(stage4.html).toContain('data-board-screen="present"');
    expect(stage4.html).toContain('A3 · 上游模型 · 详情');
    expect(stage4.html).toContain('FRAME_1E_REAL_HTML');
    expect(stage4.html).toContain('__cdsBoardBridge');
    expect(stage4.html).toContain('proto-nav');
    expect(stage4.html).not.toContain('等你处理');
  });

  it('2D 画板深链刷新期间展示画板专属骨架与加载态，不闪现稿件列表骨架或列表卡片，并在 404 时给出可恢复提示', () => {
    const canvasUrl = '/design?project=prd-agent&board=BRD-03BDE2';

    const loadingInitial = renderAtUrl(canvasUrl, () => ({ loading: true }));
    expect(loadingInitial.html).toContain('data-design-board-skeleton');
    expect(loadingInitial.html).not.toContain('等你处理');
    expect(loadingInitial.html).not.toContain('文件夹');

    const loadingAfterSummary = renderAtUrl(canvasUrl, endpoint => {
      if (endpoint === '/api/projects?view=workspace-picker') {
        return { loading: false, data: { projects: [{ id: projectId, name: 'MAP 平台' }] } };
      }
      if (endpoint === '/api/projects/prd-agent/design?view=summary') {
        return { loading: false, data: baseSummaryWorkspace };
      }
      return { loading: true };
    });
    expect(loadingAfterSummary.html).toContain('正在读取草稿');
    expect(loadingAfterSummary.html).not.toContain('等你处理');
    expect(loadingAfterSummary.html).not.toContain('open-new-board-btn');

    const draftAliasLoading = renderAtUrl('/design?project=prd-agent&draft=BRD-03BDE2', endpoint => {
      if (endpoint === '/api/projects?view=workspace-picker') {
        return { loading: false, data: { projects: [{ id: projectId, name: 'MAP 平台' }] } };
      }
      if (endpoint === '/api/projects/prd-agent/design?view=summary') {
        return { loading: false, data: baseSummaryWorkspace };
      }
      return { loading: true };
    });
    expect(draftAliasLoading.html).toContain('正在读取草稿');

    const notFound = renderAtUrl('/design?project=prd-agent&board=BRD-MISSING', endpoint => {
      if (endpoint === '/api/projects?view=workspace-picker') {
        return { loading: false, data: { projects: [{ id: projectId, name: 'MAP 平台' }] } };
      }
      if (endpoint === '/api/projects/prd-agent/design?view=summary') {
        return { loading: false, data: baseSummaryWorkspace };
      }
      if (endpoint === '/api/projects/prd-agent/design/boards?view=summary') {
        return { loading: false, data: { projectId, boards: [] } };
      }
      if (endpoint === '/api/projects/prd-agent/design/boards/BRD-MISSING') {
        return { loading: false, error: '无法读取此项目或记录，请确认链接或选择已获授权的项目。' };
      }
      return { loading: false };
    });
    expect(notFound.html).toContain('无法读取此项目或记录');
    expect(notFound.html).toContain('返回设计主页');
  });
});
