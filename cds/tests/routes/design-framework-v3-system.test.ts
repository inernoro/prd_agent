import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDesignWorkspaceRouter } from '../../src/routes/design-workspace.js';
import { DesignWorkspaceService, type DesignActor, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import {
  BUILTIN_FRAMEWORK_ORDER,
  BUILTIN_FRAMEWORK_PROFILES,
} from '../../src/shared/builtin-framework-profiles.js';
import { resolveFrameworkProfile } from '../../src/shared/design-framework-profile.js';
import type { DesignWorkspace } from '../../src/shared/design-workspace.js';
import {
  DesignFrameworkHub,
  DesignFrameworkView,
  DesignMaterialView,
  FrameworkFullscreenCanvas,
  deriveLiveProjectBindings,
  nextUnusedCustomBoardNo,
  runGuardedFrameworkCommand,
} from '../../web/src/pages/design-workspace/DesignFramework.js';

const fromWeb = createRequire(path.resolve('web/package.json'));
const { MemoryRouter } = fromWeb('react-router-dom');

const EMOJI_OR_CIRCLED_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2139}\u{2460}-\u{2473}]/u;
const FORBIDDEN_DARK_HEX_IN_WEB_RE = /#(?:0a0a0f|0d0f12|03080a|121a24|141923)\b/i;

const projectId = 'fixture-v3-framework-system';
const actor: DesignActor = {
  kind: 'human',
  id: 'fixture-steward',
  label: '林岚',
  steward: true,
  permissions: ['read', 'write', 'propose', 'approve'],
};

describe('CDS V3 four-system design framework & custom permission contract', () => {
  let directory: string;
  let server: Server;
  let api: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cds-framework-v3-'));
    const store = new FileProjectRevisionStore<DesignWorkspaceCommit>(directory);
    const service = new DesignWorkspaceService(store, { now: () => new Date('2026-12-13T04:00:00.000Z') });
    const app = express();
    app.use(
      '/api',
      createDesignWorkspaceRouter({
        service,
        resolveAccess: (_req, project) =>
          project === projectId || project === 'defd4695ab5f' ? actor : null,
      }),
    );
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing test server address');
    api = `http://127.0.0.1:${addr.port}/api/projects/${projectId}/design`;
  });

  afterEach(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function postCommand(type: string, fields: Record<string, unknown>) {
    return fetch(`${api}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, requestId: randomUUID(), ...fields }),
    });
  }

  async function publishFramework(frameworkId: string, expectedVersion: number, title: string, tokens: Record<string, unknown>) {
    return fetch(`${api}/frameworks/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'framework.publish',
        requestId: randomUUID(),
        frameworkId,
        expectedVersion,
        title,
        sourceCommit: '1f5abd00c5f371eed56dbd1fc3a0e9c17b581f8d',
        material: {
          tokens,
          rules: '### R-01 公共壳挂载\n所有画面复用正式壳体。',
          components: '## 标准组件\n14 类活体交互标本。',
        },
      }),
    });
  }

  async function getWorkspace(): Promise<DesignWorkspace> {
    const res = await fetch(api);
    expect(res.status).toBe(200);
    return res.json();
  }

  it('validates all 4 built-in frameworks (CDS, MAP, LLMGW, FIELD-MOBILE) have 100% populated 00-04 artboards and zero Emoji/dark-hex leaks', async () => {
    expect(BUILTIN_FRAMEWORK_ORDER).toEqual(['FW-CDS-UI', 'FW-MAP-ADMIN', 'FW-LLMGW', 'FW-FIELD-MOBILE']);

    for (const id of BUILTIN_FRAMEWORK_ORDER) {
      const p = BUILTIN_FRAMEWORK_PROFILES[id];
      expect(p, `${id} profile exists`).toBeDefined();
      expect(p.id).toBe(id);

      // 00 Home
      expect(p.shellConventions.length).toBeGreaterThanOrEqual(5);
      expect(p.shellConventions.map(s => s.pin)).toEqual(
        Array.from({ length: p.shellConventions.length }, (_, idx) => String(idx + 1).padStart(2, '0')),
      );
      expect(p.agentManifest.shellMarker.length).toBeGreaterThan(2);
      expect(p.agentManifest.hardGates.length).toBeGreaterThanOrEqual(4);
      expect(p.charterSummary.intent.length).toBeGreaterThan(10);

      // Briefs 00..04
      for (const boardNo of ['00', '01', '02', '03', '04'] as const) {
        expect(p.artboardBriefs[boardNo].definition.length).toBeGreaterThan(8);
        expect(p.artboardBriefs[boardNo].howTo.length).toBeGreaterThan(8);
        expect(p.artboardBriefs[boardNo].costOfViolation.length).toBeGreaterThan(8);
      }

      // 01 Principles & IA (10 sections)
      expect(p.principles).toHaveLength(8);
      expect(p.flowSteps.length).toBeGreaterThanOrEqual(4);
      expect(p.archZones.length).toBeGreaterThanOrEqual(2);
      expect(p.adjustments).toHaveLength(9);
      expect(p.terms.length).toBeGreaterThanOrEqual(5);
      expect(p.readability.length).toBeGreaterThanOrEqual(4);
      expect(p.workbenchEntries.length).toBeGreaterThanOrEqual(4);
      expect(p.reminders.length).toBeGreaterThanOrEqual(3);
      expect(p.conventions).toHaveLength(13);
      expect(p.specialModeRows.length).toBeGreaterThanOrEqual(5);

      // 02 Design Spec
      expect(
        p.palettes.primary.length + p.palettes.neutral.length + p.palettes.semantic.length + p.palettes.dedicated.length,
      ).toBe(20);
      expect(p.statusMappings).toHaveLength(9);
      expect(p.typeScale.length).toBeGreaterThanOrEqual(6);
      expect(p.spacingScale.length).toBeGreaterThanOrEqual(6);
      expect(p.radii.length).toBeGreaterThanOrEqual(4);
      expect(p.elevations).toHaveLength(4);
      expect(p.codeMappings.length).toBeGreaterThanOrEqual(5);

      // 03 Components (14 domain-specific interactive specimens)
      expect(p.componentSpecimens, `${id} has 14 component specimens`).toHaveLength(14);
      for (const comp of p.componentSpecimens) {
        expect(comp.title.length).toBeGreaterThan(2);
        expect(comp.codeRef.length).toBeGreaterThan(2);
        expect(comp.rule.length).toBeGreaterThan(6);
      }

      // 04 Universal States (10 domain-specific recovery contracts)
      expect(p.stateSpecimens, `${id} has 10 state specimens`).toHaveLength(10);
      for (const st of p.stateSpecimens) {
        expect(st.headline.length).toBeGreaterThan(2);
        expect(st.description.length).toBeGreaterThan(4);
        expect(st.ruleContract.length).toBeGreaterThan(4);
      }

      // Zero Emoji & zero circled numbers
      expect(EMOJI_OR_CIRCLED_RE.test(JSON.stringify(p)), `${id} must contain zero Emoji or U+2460-U+2473 circled numbers`).toBe(false);
    }

    // Domain distinctiveness & real shellMarker checks across the 4 systems
    expect(BUILTIN_FRAMEWORK_PROFILES['FW-LLMGW'].agentManifest.shellMarker).toBe('lg-console-shell');
    expect(JSON.stringify(BUILTIN_FRAMEWORK_PROFILES['FW-MAP-ADMIN'].componentSpecimens)).toContain('SegmentPills');
    expect(JSON.stringify(BUILTIN_FRAMEWORK_PROFILES['FW-LLMGW'].componentSpecimens)).toContain('GenerationDetailsDrawer');
    expect(JSON.stringify(BUILTIN_FRAMEWORK_PROFILES['FW-LLMGW'].stateSpecimens)).toContain('服务网关设置');
    expect(JSON.stringify(BUILTIN_FRAMEWORK_PROFILES['FW-FIELD-MOBILE'].componentSpecimens)).toContain('GloveStepper');
    expect(JSON.stringify(BUILTIN_FRAMEWORK_PROFILES['FW-FIELD-MOBILE'].stateSpecimens)).toContain('离线');

    // Light-theme zero-dark-hardcode check on formal web CSS (zero hex even in comments!) & TSX
    const cssText = await readFile(path.resolve('web/src/pages/design-workspace/design-framework-v2.css'), 'utf8');
    const tsxText = await readFile(path.resolve('web/src/pages/design-workspace/DesignFramework.tsx'), 'utf8');
    expect(/#[0-9a-f]{3,8}\b/i.test(cssText)).toBe(false);
    expect(FORBIDDEN_DARK_HEX_IN_WEB_RE.test(cssText)).toBe(false);
    expect(FORBIDDEN_DARK_HEX_IN_WEB_RE.test(tsxText)).toBe(false);
    expect(EMOJI_OR_CIRCLED_RE.test(cssText)).toBe(false);
    expect(EMOJI_OR_CIRCLED_RE.test(tsxText)).toBe(false);
  });

  it('accepts >120KB tokens (up to 600KB) and persists customBoards, disabledSections, and outer governance commands with SSR rendering', async () => {
    const baseProfile = structuredClone(BUILTIN_FRAMEWORK_PROFILES['FW-FIELD-MOBILE']);
    // Simulate a rich 180KB tokens payload with embedded custom assets/metadata (> old 120KB limit, < 600KB limit)
    const paddingNote = '结构化令牌扩展说明'.repeat(11_000);
    const publishRes = await publishFramework('FW-SPECIAL-VIDEO', 0, '视频分镜创作特殊框架', {
      profile: {
        ...baseProfile,
        id: 'FW-SPECIAL-VIDEO',
        systemKey: 'custom',
        systemName: '视频分镜工坊',
        displayTitle: '视频分镜创作特殊框架',
      },
      extendedMetadataNote: paddingNote,
    });
    expect(publishRes.status).toBe(201);

    // 1. Add custom board 05 + exempt inapplicable 01.workbench section via framework.custom.board
    const customBoardRes = await postCommand('framework.custom.board', {
      frameworkId: 'FW-SPECIAL-VIDEO',
      board: {
        no: '05',
        shortTitle: '分镜时间轴与音画同步',
        headline: '05 · 分镜时间轴与音画轨同步协议',
        lead: '针对视频分镜特殊画布追加的专属时间轴帧率、字幕安全区与转场动效契约。',
        brief: {
          definition: '定义 Remotion 分镜轨道、30/60fps 关键帧吸附与底部 15% 字幕安全区。',
          howTo: '所有镜头卡片按时间轴刻度对齐，预览播放保持音画零漂移。',
          costOfViolation: '突破底部字幕安全区会导致成片导出时字幕裁切重叠。',
        },
        sections: [
          {
            id: 'timeline-rules',
            kind: 'cards',
            title: '分镜轨道与字幕安全区硬规则',
            cards: [
              {
                badge: '05.1',
                title: '底部 15% 字幕防裁切安全带',
                body: '画面底部预留安全区，核心主体与按钮严禁压入字幕轨道带。',
                rule: '成片导出自动门禁校验',
              },
            ],
          },
        ],
      },
      disabledSections: {
        '01.workbench': '视频分镜采用全屏时间轴轨道画布，显式豁免常规桌面管理后台多区块入口表。',
      },
    });
    expect(customBoardRes.status).toBe(201);
    const customBoardBody = await customBoardRes.json();
    expect(customBoardBody.result.version).toBe(2);

    // 2. Outer governance tier switching, parallel multi-framework binding (loose), strict guard, and FWP proposal
    expect((await postCommand('framework.governance.tier', { tier: 'strict' })).status).toBe(201);
    // Strict mode rejects multi-framework parallel binding
    const badParallel = await postCommand('framework.governance.bind', {
      id: 'bind-video-canvas',
      targetType: '模块',
      systemLabel: 'VIDEO',
      moduleName: '视频工坊 / 时间轴画布',
      title: '多轨分镜编排舞台',
      tier: 'strict',
      primaryFramework: 'FW-SPECIAL-VIDEO',
      primaryVersion: 1,
      parallelFrameworks: ['FW-MAP-ADMIN'],
    });
    expect(badParallel.status).toBe(400);

    // Switch back to explicit loose mode & bind parallel frameworks
    expect((await postCommand('framework.governance.tier', { tier: 'loose' })).status).toBe(201);
    const okParallel = await postCommand('framework.governance.bind', {
      id: 'bind-video-canvas',
      targetType: '模块',
      systemLabel: 'VIDEO',
      moduleName: '视频工坊 / 时间轴画布',
      title: '多轨分镜编排舞台',
      tier: 'loose',
      primaryFramework: 'FW-SPECIAL-VIDEO',
      primaryVersion: 1,
      parallelFrameworks: ['FW-MAP-ADMIN', 'FW-LLMGW'],
      refactorScope: '全屏多轨时间轴替代常规单列列表',
    });
    expect(okParallel.status).toBe(201);

    const propCreate = await postCommand('framework.proposal.create', {
      frameworkId: 'FW-SPECIAL-VIDEO',
      pillar: '05 分镜时间轴与音画同步',
      title: '新增多语种双行字幕轨高度令牌',
      fromDesign: 'DSN-VIDEO-01',
      summary: '支持中英双语字幕同时渲染不遮挡前景人物。',
    });
    expect(propCreate.status).toBe(201);
    const propReceipt = await propCreate.json();
    const proposalId = propReceipt.result.id as string;
    expect(proposalId).toMatch(/^FWP-/);
    expect((await postCommand('framework.proposal.status', { proposalId, status: 'accepted' })).status).toBe(201);

    // 3. Read workspace & verify SSR DOM rendering of 6-board fullscreen canvas + exempted section + detail tabs
    const ws = await getWorkspace();
    expect(ws.frameworkGovernance?.activeTier).toBe('loose');
    expect(ws.frameworkGovernance?.bindings.find(b => b.id === 'bind-video-canvas')?.parallelFrameworks).toEqual([
      'FW-MAP-ADMIN',
      'FW-LLMGW',
    ]);
    expect(ws.frameworkGovernance?.proposals.find(p => p.id === proposalId)?.status).toBe('accepted');

    const specialFw = ws.frameworks.find(f => f.id === 'FW-SPECIAL-VIDEO')!;
    expect(specialFw.versions).toHaveLength(2);
    expect(specialFw.versions[0].version).toBe(1);
    expect(specialFw.versions[0].adoption).toBeNull();
    expect(resolveFrameworkProfile(specialFw, specialFw.versions[0]).customBoards ?? []).toHaveLength(0);
    expect(specialFw.versions[1].version).toBe(2);
    expect(specialFw.versions[1].adoption).toBeNull();
    const resolved = resolveFrameworkProfile(specialFw, specialFw.versions.at(-1));
    expect(resolved.customBoards).toHaveLength(1);
    expect(resolved.customBoards?.[0].no).toBe('05');
    expect(resolved.disabledSections?.['01.workbench']).toContain('显式豁免');

    const canvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-SPECIAL-VIDEO&mode=canvas`] },
        createElement(FrameworkFullscreenCanvas, { workspace: ws }),
      ),
    );
    expect(canvasHtml).toContain('全部 6 板');
    expect(canvasHtml).toContain('分镜时间轴与音画同步');
    expect(canvasHtml).toContain('特殊框架自定义豁免');
    expect(canvasHtml).toContain('约束机制 · 当前【宽松】');

    const detailHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-SPECIAL-VIDEO&tab=overview`] },
        createElement(DesignFrameworkView, {
          framework: specialFw,
          tab: 'overview',
          onTab: () => {},
          workspace: ws,
        }),
      ),
    );
    expect(detailHtml).toContain('aria-label="框架标签"');
    expect(detailHtml).toContain('初衷与范围');
    expect(detailHtml).toContain('全屏 6 画板工作台');
    expect(detailHtml).toContain('分镜时间轴与音画同步');

    const hubHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&view=frameworks`] },
        createElement(DesignFrameworkHub, {
          workspace: ws,
          frameworks: ws.frameworks,
          designs: [],
          onSelectFramework: () => {},
        }),
      ),
    );
    expect(hubHtml).toContain('dw-framework-card');
    expect(hubHtml).toContain('6 张规范画板');
  });

  it('enforces pending adoption & revision immutability on framework.custom.board, zero prototype fixtures in empty projects, and faithful raw material rendering', async () => {
    // 1. Empty project governance state has zero prototype fixtures (DSN-MAP04 / DSN-AC303)
    expect((await postCommand('framework.governance.tier', { tier: 'standard' })).status).toBe(201);
    const emptyWs = await getWorkspace();
    expect(emptyWs.frameworkGovernance?.activeTier).toBe('standard');
    expect(emptyWs.frameworkGovernance?.bindings).toEqual([]);
    expect(emptyWs.frameworkGovernance?.proposals).toEqual([]);

    const emptyHubHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&view=frameworks`] },
        createElement(DesignFrameworkHub, {
          workspace: emptyWs,
          frameworks: emptyWs.frameworks,
          designs: [],
          onSelectFramework: () => {},
        }),
      ),
    );
    expect(emptyHubHtml).not.toContain('DSN-MAP04');
    expect(emptyHubHtml).not.toContain('DSN-AC303');
    expect(emptyHubHtml).not.toContain('FWP-14');

    // 2. framework.custom.board on unregistered built-in creates pending v1 (adoption: null, charter.status: draft)
    const unregCustomRes = await postCommand('framework.custom.board', {
      frameworkId: 'FW-MAP-ADMIN',
      disabledSections: { '01.specialMode': '该模块无需特殊户外模式表。' },
    });
    expect(unregCustomRes.status).toBe(201);
    let wsAfterUnreg = await getWorkspace();
    let mapFw = wsAfterUnreg.frameworks.find(f => f.id === 'FW-MAP-ADMIN')!;
    expect(mapFw.versions).toHaveLength(1);
    expect(mapFw.versions[0].version).toBe(1);
    expect(mapFw.versions[0].adoption).toBeNull();
    expect(mapFw.versions[0].charter?.status).toBe('draft');

    // Human steward adopts v1, then calls framework.custom.board again -> v1 remains adopted & unchanged, v2 appended pending
    expect((await postCommand('framework.adopt', { frameworkId: 'FW-MAP-ADMIN', version: 1 })).status).toBe(201);
    const adoptedSnapshot = (await getWorkspace()).frameworks.find(f => f.id === 'FW-MAP-ADMIN')!.versions[0];
    expect(adoptedSnapshot.adoption).not.toBeNull();

    const secondCustomRes = await postCommand('framework.custom.board', {
      frameworkId: 'FW-MAP-ADMIN',
      board: {
        no: '05',
        shortTitle: '工作流编排画布',
        headline: '05 · 节点连线与调试轨约定',
        lead: '针对可视化工作流追加的画板规范。',
        brief: {
          definition: '规定节点最小间距与端口配色。',
          howTo: '吸附 8px 网格并保持端口语义色一致。',
          costOfViolation: '连线交叉无法追踪异常节点。',
        },
        sections: [
          {
            id: 'node-grid',
            kind: 'kv',
            title: '节点网格吸附',
            items: [{ label: '网格步进', value: '统一按 8px 步进吸附。' }],
          },
        ],
      },
    });
    expect(secondCustomRes.status).toBe(201);
    wsAfterUnreg = await getWorkspace();
    mapFw = wsAfterUnreg.frameworks.find(f => f.id === 'FW-MAP-ADMIN')!;
    expect(mapFw.versions).toHaveLength(2);
    expect(mapFw.versions[0]).toEqual(adoptedSnapshot);
    expect(mapFw.versions[1].version).toBe(2);
    expect(mapFw.versions[1].adoption).toBeNull();
    expect(mapFw.versions[1].charter?.status).toBe('draft');

    // 3. Legacy/raw framework revision (even on built-in ID FW-CDS-UI without tokens.profile) renders actual registered material without template leakage
    const legacyPub = await fetch(`${api}/frameworks/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'framework.publish',
        requestId: randomUUID(),
        frameworkId: 'FW-CDS-UI',
        expectedVersion: 0,
        title: '历史原始材料框架 v1',
        sourceCommit: '2a5abd00c5f371eed56dbd1fc3a0e9c17b581f8d',
        material: {
          tokens: { colors: [{ name: 'LegacyBrand', value: '#1f5eff', usage: '历史主品牌色' }] },
          rules: '### R-LEGACY-01 历史专属规则标题\n必须完整保留并展示历史段落正文，不得被内置模板覆盖。',
          components: '## LegacyDataGrid\n历史表格组件原始 Markdown 契约说明全文。',
          skeleton: '<main class="legacy-shell-root">Legacy Shell Skeleton</main>',
        },
      }),
    });
    expect(legacyPub.status).toBe(201);
    const wsLegacy = await getWorkspace();
    const legacyFw = wsLegacy.frameworks.find(f => f.id === 'FW-CDS-UI')!;

    const renderTab = (tab: 'overview' | 'principles' | 'tokens' | 'components' | 'adoption') =>
      renderToStaticMarkup(
        createElement(
          MemoryRouter,
          { initialEntries: [`/design?project=${projectId}&framework=FW-CDS-UI&tab=${tab}`] },
          createElement(DesignFrameworkView, {
            framework: legacyFw,
            tab,
            onTab: () => {},
            workspace: wsLegacy,
          }),
        ),
      );

    const overviewHtml = renderTab('overview');
    expect(overviewHtml).toContain('legacy-shell-root');
    expect(overviewHtml).toContain('历史原始材料框架 v1');

    const principlesHtml = renderTab('principles');
    expect(principlesHtml).toContain('R-LEGACY-01 历史专属规则标题');
    expect(principlesHtml).toContain('必须完整保留并展示历史段落正文，不得被内置模板覆盖。');
    expect(principlesHtml).not.toContain('提醒规则：同一件事只提醒一次');

    const tokensHtml = renderTab('tokens');
    expect(tokensHtml).toContain('LegacyBrand');
    expect(tokensHtml).toContain('已登记原始设计令牌（spec/tokens.json）');
    expect(tokensHtml).not.toContain('图标（32 枚标准语义集）');

    const componentsHtml = renderTab('components');
    expect(componentsHtml).toContain('LegacyDataGrid');
    expect(componentsHtml).toContain('历史表格组件原始 Markdown 契约说明全文。');

    const adoptionHtml = renderTab('adoption');
    expect(adoptionHtml).not.toContain('DSN-MAP04');
    expect(adoptionHtml).not.toContain('DSN-AC303');
  });

  it('clears top-level token overlays when removing customBoards/disabledSections and rejects optimistic state on failed command persistence', async () => {
    const sampleBoard05 = {
      no: '05',
      shortTitle: '初始顶层扩展板',
      headline: '05 · 初始顶层扩展板',
      lead: '发布在顶层 tokens.customBoards 的初始画板。',
      brief: {
        definition: '验证顶层覆盖清理。',
        howTo: '删除后不得从顶层复活。',
        costOfViolation: '旧画板残留。',
      },
      sections: [
        {
          id: 'top-sec',
          kind: 'kv',
          title: '顶层键值',
          items: [{ label: '状态', value: '初始存在' }],
        },
      ],
    };

    // 1a. Embedded profile + top-level customBoards & disabledSections -> removing board 05 and clearing exemptions stays removed
    const pubRes = await publishFramework('FW-OVERLAY-CLEAN', 0, '顶层覆盖清理验证框架', {
      profile: structuredClone(BUILTIN_FRAMEWORK_PROFILES['FW-CDS-UI']),
      customBoards: [sampleBoard05],
      disabledSections: { '01.workbench': '初始顶层豁免原因' },
    });
    expect(pubRes.status).toBe(201);

    const wsV1 = await getWorkspace();
    const fwV1 = wsV1.frameworks.find(f => f.id === 'FW-OVERLAY-CLEAN')!;
    const resolvedV1 = resolveFrameworkProfile(fwV1, fwV1.versions[0]);
    expect(resolvedV1.customBoards).toHaveLength(1);
    expect(resolvedV1.disabledSections?.['01.workbench']).toBe('初始顶层豁免原因');

    const clearRes = await postCommand('framework.custom.board', {
      frameworkId: 'FW-OVERLAY-CLEAN',
      removeNo: '05',
      disabledSections: {},
    });
    expect(clearRes.status).toBe(201);

    const wsV2 = await getWorkspace();
    const fwV2 = wsV2.frameworks.find(f => f.id === 'FW-OVERLAY-CLEAN')!;
    expect(fwV2.versions).toHaveLength(2);
    const resolvedV2 = resolveFrameworkProfile(fwV2, fwV2.versions[1]);
    expect(resolvedV2.customBoards).toBeUndefined();
    expect(resolvedV2.disabledSections).toBeUndefined();

    // 1b. Raw material framework (without tokens.profile) with top-level customBoards/disabledSections also cleans up without injecting synthetic profile
    const rawPubRes = await publishFramework('FW-RAW-OVERLAY', 0, '原始材料顶层清理框架', {
      colors: [{ name: 'RawBlue', value: '#2255dd' }],
      customBoards: [sampleBoard05],
      disabledSections: { '01.workbench': '原始材料顶层豁免' },
    });
    expect(rawPubRes.status).toBe(201);
    expect(
      (
        await postCommand('framework.custom.board', {
          frameworkId: 'FW-RAW-OVERLAY',
          removeNo: '05',
          disabledSections: {},
        })
      ).status,
    ).toBe(201);
    const wsRawV2 = await getWorkspace();
    const rawFwV2 = wsRawV2.frameworks.find(f => f.id === 'FW-RAW-OVERLAY')!;
    expect(rawFwV2.versions[1].material.tokens?.profile).toBeUndefined();
    const resolvedRawV2 = resolveFrameworkProfile(rawFwV2, rawFwV2.versions[1]);
    expect(resolvedRawV2.customBoards).toBeUndefined();
    expect(resolvedRawV2.disabledSections).toBeUndefined();

    // 2. Guarded frontend command gate rejects failed / busy / read-only persistence before committing UI state
    const writableWs = wsV2;
    const readOnlyWs: DesignWorkspace = {
      ...wsV2,
      permissions: { ...wsV2.permissions, write: false },
    };

    expect(
      await runGuardedFrameworkCommand(async () => false, writableWs, 'framework.governance.bind', { id: 'b1' }),
    ).toBe(false);
    let invokedOnReadOnly = false;
    expect(
      await runGuardedFrameworkCommand(
        async () => {
          invokedOnReadOnly = true;
          return true;
        },
        readOnlyWs,
        'framework.governance.bind',
        { id: 'b1' },
      ),
    ).toBe(false);
    expect(invokedOnReadOnly).toBe(false);
    expect(
      await runGuardedFrameworkCommand(async () => true, writableWs, 'framework.governance.bind', { id: 'b1' }),
    ).toBe(true);
    expect(await runGuardedFrameworkCommand(undefined, undefined, 'framework.governance.bind', { id: 'b1' })).toBe(true);

    // 3. Unused custom board number allocation after gaps (e.g., 05 deleted while 06 survives -> allocates 07, never 06)
    expect(nextUnusedCustomBoardNo([])).toBe('05');
    expect(nextUnusedCustomBoardNo([{ no: '06' }])).toBe('07');
    expect(nextUnusedCustomBoardNo([{ no: '05' }, { no: '08' }])).toBe('09');

    // 4. Detail page selector only offers registered frameworks in workspace.frameworks (no broken unregistered built-in options)
    const detailSelectorHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-OVERLAY-CLEAN&tab=overview`] },
        createElement(DesignFrameworkView, {
          framework: fwV2,
          tab: 'overview',
          onTab: () => {},
          workspace: wsRawV2,
        }),
      ),
    );
    expect(detailSelectorHtml).toContain('FW-OVERLAY-CLEAN');
    expect(detailSelectorHtml).toContain('FW-RAW-OVERLAY');
    expect(detailSelectorHtml).not.toContain('<option value="FW-LLMGW">');

    // 5. Shared DesignMaterialView (used by DesignRationale for drafts) preserves draft-specific tokens/materials without leaking CDS template
    const draftMaterial = {
      tokens: {
        colors: [{ name: 'MapDraftAccent', light: '#0f766e', dark: '#2dd4bf', use: '稿件专属强调色' }],
        typography: [{ use: '稿件主标题', size: 22, weight: 700 }],
        spacing: [4, 8, 16, 24],
        radii: { card: 14 },
      },
      components: '## DraftTimelineCard\n稿件专属时间轴卡片说明。',
      rules: '### D-01 稿件局部约束\n保留稿件自身规则条目。',
    };
    const draftTokensHtml = renderToStaticMarkup(createElement(DesignMaterialView, { material: draftMaterial, tab: 'tokens' }));
    expect(draftTokensHtml).toContain('MapDraftAccent');
    expect(draftTokensHtml).toContain('稿件主标题');
    expect(draftTokensHtml).toContain('间距与圆角');
    expect(draftTokensHtml).not.toContain('CDS 公共界面框架');

    const draftComponentsHtml = renderToStaticMarkup(
      createElement(DesignMaterialView, { material: draftMaterial, tab: 'components' }),
    );
    expect(draftComponentsHtml).toContain('DraftTimelineCard');
    expect(draftComponentsHtml).not.toContain('CDS 公共界面框架');

    const emptySkeletonHtml = renderToStaticMarkup(
      createElement(DesignMaterialView, { material: draftMaterial, tab: 'skeleton' }),
    );
    expect(emptySkeletonHtml).toContain('没有附加页面骨架');

    // 6. Fullscreen canvas renders command error feedback alert, and DesignFrameworkView filters proposals strictly by framework.id
    const canvasAlertHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-OVERLAY-CLEAN&mode=canvas`] },
        createElement(FrameworkFullscreenCanvas, {
          workspace: wsRawV2,
          feedback: createElement('div', { role: 'alert', className: 'dw-message ep-error' }, '会话已过期，请重新登录后保存'),
        }),
      ),
    );
    expect(canvasAlertHtml).toContain('会话已过期，请重新登录后保存');

    expect(
      (
        await postCommand('framework.proposal.create', {
          frameworkId: 'FW-OVERLAY-CLEAN',
          pillar: '02 设计规范',
          title: 'FW-OVERLAY-CLEAN 专属色板扩充提议',
          fromDesign: 'DSN-OV-01',
          summary: '仅归属 FW-OVERLAY-CLEAN。',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await postCommand('framework.proposal.create', {
          frameworkId: 'FW-RAW-OVERLAY',
          pillar: '03 组件规范',
          title: 'FW-RAW-OVERLAY 异构框架组件提议',
          fromDesign: 'DSN-RAW-02',
          summary: '仅归属 FW-RAW-OVERLAY，不得串入其他框架。',
        })
      ).status,
    ).toBe(201);

    const wsWithTwoProposals = await getWorkspace();
    const overlayHistoryHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-OVERLAY-CLEAN&tab=history`] },
        createElement(DesignFrameworkView, {
          framework: wsWithTwoProposals.frameworks.find(f => f.id === 'FW-OVERLAY-CLEAN')!,
          tab: 'history',
          onTab: () => {},
          workspace: wsWithTwoProposals,
        }),
      ),
    );
    expect(overlayHistoryHtml).toContain('FW-OVERLAY-CLEAN 专属色板扩充提议');
    expect(overlayHistoryHtml).toContain('补充框架提议队列 (1)');
    expect(overlayHistoryHtml).not.toContain('FW-RAW-OVERLAY 异构框架组件提议');

    // 7. Partial nested profile objects (e.g. livePreview missing railItems, partial agentManifest/artboardBriefs) merge defaults safely without crashing SSR
    const partialPub = await publishFramework('FW-PARTIAL-NESTED', 0, '局部嵌套档案合并框架', {
      profile: {
        id: 'FW-PARTIAL-NESTED',
        displayTitle: '局部嵌套档案框架',
        livePreview: { workspaceHeadline: '局部自定义预览主标题' },
        agentManifest: { shellMarker: 'partial-custom-shell' },
        charterSummary: { intent: '验证局部嵌套对象安全回退默认数组' },
        artboardBriefs: { '00': { shortTitle: '局部首页简报' } },
      },
    });
    expect(partialPub.status).toBe(201);
    const wsPartial = await getWorkspace();
    const partialFw = wsPartial.frameworks.find(f => f.id === 'FW-PARTIAL-NESTED')!;
    const resolvedPartial = resolveFrameworkProfile(partialFw, partialFw.versions[0]);
    expect(resolvedPartial.livePreview.workspaceHeadline).toBe('局部自定义预览主标题');
    expect(resolvedPartial.livePreview.railItems.length).toBeGreaterThan(0);
    expect(resolvedPartial.agentManifest.hardGates.length).toBeGreaterThan(0);
    expect(resolvedPartial.charterSummary.problems.length).toBeGreaterThan(0);
    expect(resolvedPartial.artboardBriefs['00'].shortTitle).toBe('局部首页简报');
    expect(resolvedPartial.artboardBriefs['01'].definition.length).toBeGreaterThan(0);

    const partialCanvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-PARTIAL-NESTED&mode=canvas`] },
        createElement(FrameworkFullscreenCanvas, { workspace: wsPartial }),
      ),
    );
    expect(partialCanvasHtml).toContain('局部自定义预览主标题');
    expect(partialCanvasHtml).toContain('局部首页简报');

    // 8. deriveLiveProjectBindings refreshes live draft/module framework & version metadata while keeping saved governance tier
    const evolvedWs: DesignWorkspace = {
      ...wsPartial,
      designs: [
        {
          id: 'DSN-EVOLVE-01',
          projectId,
          frozen: 2,
          comments: [],
          runs: [],
          versions: [
            {
              version: 2,
              title: '升级后 V2 新标题',
              sourceCommit: '3a5abd00c5f371eed56dbd1fc3a0e9c17b581f8d',
              sha256: '1'.repeat(64),
              prototypeId: 'proto-v2',
              createdAt: '2026-12-13T05:00:00.000Z',
              publisher: { id: 'u1', label: '林岚' },
              rationale: '',
              screens: [],
              acceptance: [],
              spec: {},
              tags: [],
              decisionIds: [],
              resolves: {},
              framework: 'FW-RAW-OVERLAY',
              frameworkVersion: 2,
            },
          ],
        },
      ],
    };
    const mergedBindings = deriveLiveProjectBindings(
      evolvedWs,
      [
        {
          id: 'bind-dsn-DSN-EVOLVE-01',
          targetType: '稿件',
          systemLabel: projectId,
          moduleName: '旧分组',
          title: '旧版 V1 标题',
          designId: 'DSN-EVOLVE-01',
          versionLabel: 'V1',
          tier: 'strict',
          primaryFramework: 'FW-OVERLAY-CLEAN',
          primaryVersion: 1,
          parallelFrameworks: [],
          supplements: [],
          gateSummary: '严格门禁已启用',
          updatedAt: '12-13 04:00',
          owner: '林岚',
        },
      ],
      'loose',
    );
    const evolvedRow = mergedBindings.find(b => b.designId === 'DSN-EVOLVE-01')!;
    expect(evolvedRow.tier).toBe('strict');
    expect(evolvedRow.primaryFramework).toBe('FW-RAW-OVERLAY');
    expect(evolvedRow.primaryVersion).toBe(2);
    expect(evolvedRow.title).toBe('升级后 V2 新标题');
    expect(evolvedRow.versionLabel).toBe('V2 · 实施基线');

    // 9. FrameworkFullscreenCanvas honors pinned ?version=1 even when v2 removed board 05
    const pinnedV1CanvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-OVERLAY-CLEAN&version=1&mode=canvas`] },
        createElement(FrameworkFullscreenCanvas, { workspace: wsPartial }),
      ),
    );
    expect(pinnedV1CanvasHtml).toContain('全部 6 板');
    expect(pinnedV1CanvasHtml).toContain('初始顶层扩展板');
    expect(pinnedV1CanvasHtml).toContain('切换到最新 v2 后编辑扩展板');
    expect(pinnedV1CanvasHtml).not.toContain('data-testid="open-custom-board-modal"');

    // 10. Outdated baseVersion on framework.custom.board is rejected with 409 Conflict without overwriting newer revision
    const staleBaseRes = await postCommand('framework.custom.board', {
      frameworkId: 'FW-OVERLAY-CLEAN',
      baseVersion: 1,
      disabledSections: { '01.specialMode': '基于过期版本 v1 的误提交' },
    });
    expect(staleBaseRes.status).toBe(409);

    const validBaseRes = await postCommand('framework.custom.board', {
      frameworkId: 'FW-OVERLAY-CLEAN',
      baseVersion: 2,
      disabledSections: { '01.specialMode': '基于最新版本 v2 的合法追加' },
    });
    expect(validBaseRes.status).toBe(201);

    const latestV2CanvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-OVERLAY-CLEAN&mode=canvas`] },
        createElement(FrameworkFullscreenCanvas, { workspace: wsPartial }),
      ),
    );
    expect(latestV2CanvasHtml).toContain('全部 5 板');
    expect(latestV2CanvasHtml).not.toContain('初始顶层扩展板');
  });

  it('portals mode=canvas out of AppShell grid column and isolates per-framework brand tokens and UI Kit showcase specimens', async () => {
    const pageSource = await readFile(path.resolve('web/src/pages/DesignWorkspacePage.tsx'), 'utf8');
    const cssSource = await readFile(path.resolve('web/src/pages/design-workspace/design-framework-v2.css'), 'utf8');
    expect(pageSource).toContain('createPortal(canvasNode, document.body)');
    const canvasRule = cssSource.match(/\.fw2-canvas-page\s*\{[^}]*\}/)?.[0] ?? '';
    expect(canvasRule).toContain('position: fixed');
    expect(canvasRule).toContain('inset: 0');
    expect(canvasRule).toContain('z-index: 40');

    const mobileCanvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/design?project=prd-agent&framework=FW-FIELD-MOBILE&mode=canvas'] },
        createElement(FrameworkFullscreenCanvas, {}),
      ),
    );
    expect(mobileCanvasHtml).toContain('--fw-brand:#1B3A5C');
    expect(mobileCanvasHtml).toContain('fw2-phone-trio');
    expect(mobileCanvasHtml).toContain('data-authentic="true"');
    expect(mobileCanvasHtml).toContain('fw2-comp-spec-open');
    expect(mobileCanvasHtml).not.toContain('<details');

    const catalogSource = await readFile(
      path.resolve('web/src/pages/design-workspace/CommercialUiCatalog.tsx'),
      'utf8',
    );
    expect(EMOJI_OR_CIRCLED_RE.test(catalogSource)).toBe(false);
    expect(FORBIDDEN_DARK_HEX_IN_WEB_RE.test(catalogSource)).toBe(false);

    // Strict tier: enumerates all 36 commercial UI components across 6 sold-UI-Kit categories (C-01..C-36)
    const strictCanvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/design?project=prd-agent&framework=FW-FIELD-MOBILE&mode=canvas&tier=strict'] },
        createElement(FrameworkFullscreenCanvas, {}),
      ),
    );
    expect(strictCanvasHtml).toContain('约束机制 · 当前【严格】');
    expect(strictCanvasHtml).toContain('data-testid="strict-commercial-catalog"');
    for (let i = 1; i <= 36; i += 1) {
      const id = `C-${String(i).padStart(2, '0')}`;
      expect(strictCanvasHtml).toContain(`data-commercial-id="${id}"`);
    }

    // Standard tier: locks color system + 14 reference-pack components + 10 universal states
    const standardCanvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/design?project=prd-agent&framework=FW-FIELD-MOBILE&mode=canvas&tier=standard'] },
        createElement(FrameworkFullscreenCanvas, {}),
      ),
    );
    expect(standardCanvasHtml).toContain('约束机制 · 当前【标准】');
    expect(standardCanvasHtml).toContain('标准色彩体系核心令牌');
    expect(standardCanvasHtml).toContain('标准核心组件规范（14 项参照基准）');
    expect(standardCanvasHtml).not.toContain('data-testid="strict-commercial-catalog"');

    // Loose tier: distills to essential hero + brand color DNA + 3 non-negotiable guardrails + 6 seed components
    expect(mobileCanvasHtml).toContain('宽松模式 · 三条体验底线');
    expect(mobileCanvasHtml).toContain('展开标准 14 项参考');
  });

  it('renders dedicated 1:1 MAP paper + 5-slot mobile workbench, scopes canvas switcher strictly to project frameworks, and supports framework.delete for cross-project migration', async () => {
    const fwSource = await readFile(path.resolve('web/src/pages/design-workspace/DesignFramework.tsx'), 'utf8');
    expect(fwSource).not.toContain('<details');

    for (const id of ['FW-CDS-UI', 'FW-MAP-ADMIN', 'FW-LLMGW', 'FW-FIELD-MOBILE'] as const) {
      const p = BUILTIN_FRAMEWORK_PROFILES[id];
      const pubRes = await publishFramework(id, 0, p.displayTitle, { profile: p });
      expect(pubRes.status).toBe(201);
      const adoptRes = await postCommand('framework.adopt', { frameworkId: id, version: 1 });
      expect(adoptRes.status).toBe(201);
    }

    const beforeWs = await getWorkspace();
    expect(beforeWs.frameworks.map(f => f.id).sort()).toEqual([
      'FW-CDS-UI',
      'FW-FIELD-MOBILE',
      'FW-LLMGW',
      'FW-MAP-ADMIN',
    ]);

    // Append a custom-board v2 revision on FW-FIELD-MOBILE (reuses sourceCommit!) and adopt it
    const customV2 = await postCommand('framework.custom.board', {
      frameworkId: 'FW-FIELD-MOBILE',
      baseVersion: 1,
      board: {
        no: '05',
        shortTitle: '离线扫码防重',
        brief: { definition: '现场离线队列', howTo: 'IndexedDB 落盘', costOfViolation: '重发丢单' },
        sections: [{ id: 'sec-1', kind: 'kv', title: '队列上限', items: [{ label: 'maxQueue', value: '500' }] }],
      },
    });
    expect(customV2.status).toBe(201);
    expect((await postCommand('framework.adopt', { frameworkId: 'FW-FIELD-MOBILE', version: 2 })).status).toBe(201);

    // Atomically move FW-FIELD-MOBILE (with both v1 and shared-sourceCommit v2 + adopted state) to IMP project defd4695ab5f
    const moveRes = await postCommand('framework.move', {
      frameworkId: 'FW-FIELD-MOBILE',
      targetProjectId: 'defd4695ab5f',
    });
    expect(moveRes.status).toBe(201);

    const afterWs = await getWorkspace();
    expect(afterWs.frameworks.map(f => f.id).sort()).toEqual(['FW-CDS-UI', 'FW-LLMGW', 'FW-MAP-ADMIN']);

    const impApiUrl = api.replace(`/projects/${projectId}/design`, '/projects/defd4695ab5f/design');
    const impWsRes = await fetch(impApiUrl);
    expect(impWsRes.status).toBe(200);
    const impWs = (await impWsRes.json()) as DesignWorkspace;
    expect(impWs.frameworks.map(f => f.id)).toEqual(['FW-FIELD-MOBILE']);
    expect(impWs.frameworks[0].versions).toHaveLength(2);
    expect(impWs.frameworks[0].versions[1].adoption).toBeTruthy();

    // Project-scoped canvas switcher for prd-agent (3 frameworks) must NOT leak FW-FIELD-MOBILE even if URL asks for FW-FIELD-MOBILE
    const foreignUrlCanvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-FIELD-MOBILE&mode=canvas`] },
        createElement(FrameworkFullscreenCanvas, { workspace: afterWs }),
      ),
    );
    expect(foreignUrlCanvasHtml).not.toContain('canvas-sys-FW-FIELD-MOBILE');

    const mapCanvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-MAP-ADMIN&mode=canvas`] },
        createElement(FrameworkFullscreenCanvas, { workspace: afterWs }),
      ),
    );
    expect(mapCanvasHtml).toContain('fw2-map-bento');
    expect(mapCanvasHtml).toContain('fw2-map-paper-shell');
    expect(mapCanvasHtml).toContain('M5 7.4 10 12.8');
    expect(mapCanvasHtml).toContain('fw2-map-list');
    expect(mapCanvasHtml).toContain('fw2-map-tab5');
    expect(mapCanvasHtml).toContain('五槽固定底栏');
    expect(mapCanvasHtml).toContain('canvas-sys-FW-CDS-UI');
    expect(mapCanvasHtml).toContain('canvas-sys-FW-MAP-ADMIN');
    expect(mapCanvasHtml).toContain('canvas-sys-FW-LLMGW');
    expect(mapCanvasHtml).not.toContain('canvas-sys-FW-FIELD-MOBILE');

    // FW-CDS-UI renders 1:1 authentic CDS AppShell + ProjectListPage + 5 real live WebP screenshots (zero fake browser dots)
    const cdsOverviewHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-CDS-UI&tab=overview`] },
        createElement(DesignFrameworkView, {
          workspace: afterWs,
          framework: afterWs.frameworks.find(f => f.id === 'FW-CDS-UI')!,
          tab: 'overview',
          onSelectTab: () => {},
          onSelectFramework: () => {},
          onRefresh: () => {},
        }),
      ),
    );
    expect(cdsOverviewHtml).toContain('fw2-cds-real-shell');
    expect(cdsOverviewHtml).toContain('data-theme="light"');
    expect(cdsOverviewHtml).toContain('CDS 批次发布隔离双目标');
    expect(cdsOverviewHtml).toContain('CodeActivityCenter');
    expect(cdsOverviewHtml).toContain('WorkNote');
    expect(cdsOverviewHtml).not.toContain('data-highlighted="true"');
    expect(cdsOverviewHtml).toContain('fw2-cds-topbar');
    expect(cdsOverviewHtml).toContain('fw2-cds-rail');
    expect(cdsOverviewHtml).toContain('fw2-cds-main');
    expect(cdsOverviewHtml).toContain('cds-black-hole');
    expect(cdsOverviewHtml).toContain('MAP平台');
    expect(cdsOverviewHtml).toContain('标识中台 4.0 (IMP)');
    expect(cdsOverviewHtml).toContain('新建项目');
    expect(cdsOverviewHtml).toContain('现网实拍同步');
    expect(cdsOverviewHtml).toContain('CDS 控制台首页（白天）');
    expect(cdsOverviewHtml).toContain('375px 手机端原生导航抽屉');
    expect(cdsOverviewHtml).not.toContain('fw2-browser-dots');
    expect(cdsOverviewHtml).not.toContain('标准活体组件');

    // FW-LLMGW renders 1:1 authentic ConsoleLayout + pulse bar + LogsTable + GenerationDetailsDrawer (zero fake browser dots)
    const llmgwOverviewHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-LLMGW&tab=overview`] },
        createElement(DesignFrameworkView, {
          workspace: afterWs,
          framework: afterWs.frameworks.find(f => f.id === 'FW-LLMGW')!,
          tab: 'overview',
          onSelectTab: () => {},
          onSelectFramework: () => {},
          onRefresh: () => {},
        }),
      ),
    );
    expect(llmgwOverviewHtml).toContain('fw2-lg-real-shell');
    expect(llmgwOverviewHtml).toContain('LLM Gateway');
    expect(llmgwOverviewHtml).toContain('按 requestId 定位请求');
    expect(llmgwOverviewHtml).toContain('提交缺陷');
    expect(llmgwOverviewHtml).toContain('GenerationDetailsDrawer');
    expect(llmgwOverviewHtml).not.toContain('fw2-browser-dots');

    // Historical revisions with explicit screenshots preserve their frozen snapshot, while omitted screenshots fall back to builtin CDS_LIVE_SHOTS
    const cdsFw = afterWs.frameworks.find(f => f.id === 'FW-CDS-UI')!;
    const pinnedWithShot = resolveFrameworkProfile(cdsFw, {
      version: 1,
      title: 'CDS 历史快照',
      sourceCommit: '1f5abd00c5f371eed56dbd1fc3a0e9c17b581f8d',
      at: '2026-12-13T00:00:00.000Z',
      by: 'steward',
      material: {
        tokens: {
          profile: {
            id: 'FW-CDS-UI',
            livePreview: {
              capturedCommit: '1f5abd00',
              screenshots: [{ id: 'hist-shot-1', title: '历史版本实拍', sub: '归档基准', alt: '历史实拍', uri: 'data:image/webp;base64,AAAA' }],
            },
          },
        },
      },
    });
    expect(pinnedWithShot.livePreview.screenshots?.[0]?.id).toBe('hist-shot-1');

    const latestWithoutEmbeddedShots = resolveFrameworkProfile(cdsFw, {
      version: 6,
      title: 'CDS 最新快照',
      sourceCommit: 'a7961e7ba506194c5ccddc6dc8b58808df2afa34',
      at: '2026-12-16T11:00:00.000Z',
      by: 'steward',
      material: {
        tokens: {
          profile: {
            id: 'FW-CDS-UI',
            livePreview: {
              capturedCommit: 'a7961e7b',
            },
          },
        },
      },
    });
    expect(latestWithoutEmbeddedShots.livePreview.screenshots?.[0]?.title).toBe('CDS 控制台首页（白天）');
    expect(latestWithoutEmbeddedShots.livePreview.screenshots?.[0]?.id).toBe('cds-console-home-light');

    // Dedicated IMP workspace with only FW-FIELD-MOBILE renders only IMP's framework without MAP/CDS/LLMGW tabs or synergy table
    const impCanvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/design?project=defd4695ab5f&framework=FW-FIELD-MOBILE&mode=canvas'] },
        createElement(FrameworkFullscreenCanvas, { workspace: impWs }),
      ),
    );
    expect(impCanvasHtml).toContain('canvas-sys-FW-FIELD-MOBILE');
    expect(impCanvasHtml).not.toContain('canvas-sys-FW-CDS-UI');
    expect(impCanvasHtml).not.toContain('canvas-sys-FW-MAP-ADMIN');
    expect(impCanvasHtml).not.toContain('canvas-sys-FW-LLMGW');

    const impHubHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/design?project=defd4695ab5f&view=frameworks'] },
        createElement(DesignFrameworkHub, {
          workspace: impWs,
          frameworks: impWs.frameworks,
          designs: [],
          onSelectFramework: () => {},
        }),
      ),
    );
    expect(impHubHtml).toContain('fw-card-FW-FIELD-MOBILE');
    expect(impHubHtml).not.toContain('三大系统如何相得益彰');

    // Two-system project (only CDS + MAP, missing LLMGW) must also NOT render the 3-system synergy table
    const twoSysWs: DesignWorkspace = {
      ...afterWs,
      frameworks: afterWs.frameworks.filter(f => f.id !== 'FW-LLMGW'),
    };
    const twoSysHubHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&view=frameworks`] },
        createElement(DesignFrameworkHub, {
          workspace: twoSysWs,
          frameworks: twoSysWs.frameworks,
          designs: [],
          onSelectFramework: () => {},
        }),
      ),
    );
    expect(twoSysHubHtml).not.toContain('三大系统如何相得益彰');
  });

  it('Wave 6 framework redesign: conclusion-first adoption, structured rule cards, single current-adopted version, and single-primary Hub', async () => {
    // Publish two versions of FW-CDS-UI without embedded profile (mirroring live .design/cds-public-v3)
    expect(
      (
        await publishFramework('FW-CDS-UI', 0, 'CDS 公共界面框架', {
          colors: [{ name: 'Surface', light: '#FAF8F5', dark: '#181715' }],
        })
      ).status,
    ).toBe(201);
    expect((await postCommand('framework.adopt', { frameworkId: 'FW-CDS-UI', version: 1 })).status).toBe(201);

    const v2Res = await fetch(`${api}/frameworks/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'framework.publish',
        requestId: randomUUID(),
        frameworkId: 'FW-CDS-UI',
        expectedVersion: 1,
        title: 'CDS 公共界面框架',
        sourceCommit: 'd1d9d05336830cba7731b75a82334c671347cf3a',
        note: '收口第 5 波无横线与窄屏规范',
        material: {
          tokens: { colors: [{ name: 'Surface', light: '#FAF8F5', dark: '#181715' }] },
          rules:
            '### R-01 公共导航\n复用实际系统壳体。\n\n```md\n### R-99 代码块内示例标题不应拆卡\n```\n\n### R-05 同面无横线\n禁止堆叠通栏横线。',
          components: '## 标准组件\n卡片与工具栏。',
        },
      }),
    });
    expect(v2Res.status).toBe(201);
    expect((await postCommand('framework.adopt', { frameworkId: 'FW-CDS-UI', version: 2 })).status).toBe(201);

    const ws = await getWorkspace();
    const cdsFw = ws.frameworks.find(f => f.id === 'FW-CDS-UI')!;

    // 1. 01 交互原则 renders structured 2-col rule cards with R-01 / R-05 code pills
    const principlesHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-CDS-UI&tab=principles`] },
        createElement(DesignFrameworkView, { framework: cdsFw, tab: 'principles', onTab: () => {}, workspace: ws }),
      ),
    );
    expect(principlesHtml).toContain('fw2-raw-rules-grid');
    expect(principlesHtml).toContain('fw2-rule-code');
    expect(principlesHtml).toContain('2 条已生效');
    expect(principlesHtml).toContain('R-01');
    expect(principlesHtml).toContain('公共导航');
    expect(principlesHtml).toContain('R-05');
    expect(principlesHtml).not.toContain('fw2-rule-code">R-99');

    // 2. tab=adoption renders conclusion-first summary, suppresses duplicate adopted white box, removes duplicate constraint trigger, and sorts failed rows first
    const baseVer = {
      version: 1,
      sourceCommit: 'a'.repeat(40),
      sha256: '1'.repeat(64),
      prototypeId: 'p1',
      createdAt: '2026-12-20T00:00:00.000Z',
      publisher: { id: 'u1', label: '林岚' },
      rationale: '',
      screens: [],
      acceptance: [],
      spec: {},
      tags: [],
      decisionIds: [],
      resolves: {},
      framework: 'FW-CDS-UI',
      frameworkVersion: 1,
    };
    const draftDesign: DesignWorkspace['designs'][number] = {
      id: 'DSN-DRAFT-01',
      projectId,
      comments: [],
      runs: [],
      versions: [{ ...baseVer, title: '普通设计中稿件' }],
    };
    const failedDesign: DesignWorkspace['designs'][number] = {
      id: 'DSN-FAIL-01',
      projectId,
      frozen: 1,
      comments: [],
      runs: [{ id: 'run-1', version: 1, target: 'installed', verdict: 'failed', at: '2026-12-21T00:00:00.000Z', by: 'ci', items: [] }],
      versions: [{ ...baseVer, title: '高危未通过稿件' }],
    };
    const adoptionHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-CDS-UI&tab=adoption`] },
        createElement(DesignFrameworkView, {
          framework: cdsFw,
          tab: 'adoption',
          onTab: () => {},
          designs: [draftDesign, failedDesign],
          workspace: { ...ws, designs: [draftDesign, failedDesign] },
        }),
      ),
    );
    expect(adoptionHtml).toContain('fw2-adopt-summary');
    expect(adoptionHtml).toContain('2 / 2 份稿件落后于 v2');
    expect(adoptionHtml).toContain('1 份未通过');
    expect(adoptionHtml).not.toContain('adoption-open-meta-gov');
    expect(adoptionHtml.indexOf('高危未通过稿件')).toBeLessThan(adoptionHtml.indexOf('普通设计中稿件'));

    // 3. tab=history uses single current-adopted badge (v2 当前采用 vs v1 历史已采用), collapses 0 proposals to empty bar, and demotes proposal button
    const historyHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-CDS-UI&tab=history`] },
        createElement(DesignFrameworkView, { framework: cdsFw, tab: 'history', onTab: () => {}, workspace: ws }),
      ),
    );
    expect(historyHtml).toContain('fw2-empty-bar');
    expect(historyHtml).toContain('当前采用');
    expect(historyHtml).toContain('历史已采用');
    expect(historyHtml).not.toContain('ep-button--primary" data-testid="new-proposal-btn"');

    // 4. Hub has ONLY 1 primary CTA and renders real CDS compact shell (never CUSTOM) even without embedded profile
    const hubHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&view=frameworks`] },
        createElement(DesignFrameworkHub, {
          workspace: ws,
          frameworks: [cdsFw],
          designs: [draftDesign, failedDesign],
          onSelectFramework: () => {},
        }),
      ),
    );
    expect([...hubHtml.matchAll(/ep-button--primary/g)]).toHaveLength(1);
    expect(hubHtml).toContain('fw2-cds-real-shell');
    expect(hubHtml).not.toContain('>CUSTOM<');
  });

  it('Wave 6.5 attention protection: semantic color bucketing, unified top-right controls, progressive rule/version/hub disclosure, and live raw-material 03/04 specimens', async () => {
    const richTokens = {
      colors: [
        { name: '工作区背景', light: 'hsl(30 28% 96%)', dark: 'hsl(222 14% 6%)', use: '--surface-base · 页面底层' },
        { name: '卡片和弹层', light: 'hsl(0 0% 100%)', dark: 'hsl(222 12% 13%)', use: '--surface-raised · 抬升表面' },
        { name: '输入和内嵌区', light: 'hsl(30 24% 91%)', dark: 'hsl(222 16% 4%)', use: '--surface-sunken · 凹陷表面' },
        { name: '分隔线', light: 'hsl(30 15% 84%)', dark: 'hsl(222 10% 18%)', use: '--hairline · 细边界' },
        { name: '正文', light: 'hsl(24 20% 15%)', dark: 'hsl(240 6% 90%)', use: '--foreground · 正文和标签' },
        { name: '辅助文字', light: 'hsl(24 10% 40%)', dark: 'hsl(240 4% 60%)', use: '--muted-foreground · 描述和次级信息' },
        { name: '主操作', light: 'hsl(24 90% 50%)', dark: 'hsl(24 100% 60%)', use: '--primary · 主操作和主要焦点' },
        { name: '主操作文字', light: 'hsl(0 0% 100%)', dark: 'hsl(0 0% 100%)', use: '--primary-foreground · 主操作背景上的文本' },
        { name: '正常', light: 'hsl(161 94% 30%)', dark: 'hsl(158 64% 52%)', use: '--ok · 状态标记' },
        { name: '图表系列 1', light: 'hsl(21 90% 48%)', dark: 'hsl(21 90% 48%)', use: '--series-1 · 数据图表序列' },
      ],
      radius: { control: '0.625rem' },
      font: { sans: 'Inter Variable', mono: 'JetBrains Mono Variable' },
      skeleton: { 表面秩序: '同面无横竖线' },
    };
    const longRule =
      '### R-05 同面无横竖线与最多一圈边\n' +
      '主工作区内部优先用三层暖石表面明度差划分区域，禁止堆叠通栏横线与灰框套娃。模块内的二级分类左轨 `.cds-settings-rail` 与主内容区同底色共面，不画通高竖线，改用 `1.125rem` 留白分组；详情抽屉禁止四层描边盒嵌套；内部标签与计数徽标统一采用 `.cds-bl-pill` 浅底无描边。\n\n' +
      '### R-01 公共导航\n复用实际系统的壳体。';
    const longComponentsDoc =
      '## 公共组件来源\n' + '详细组件源码出处与差异说明段落。'.repeat(40);

    expect(
      (
        await fetch(`${api}/frameworks/publish`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'framework.publish',
            requestId: randomUUID(),
            frameworkId: 'FW-CDS-UI',
            expectedVersion: 0,
            title: 'CDS 公共界面框架',
            sourceCommit: 'd1d9d05336830cba7731b75a82334c671347cf3a',
            note: '正式收录第 1-5 波无横线表面规范（R-05 同面无横竖线、R-06 浅底无描边工具栏、R-12 对照先行、R-07 375px 窄屏可达与 R-13 紧凑边缘呼吸留白）；同步更新 charter 模块覆盖范围、components 原语清单与 tokens 骨架说明。',
            material: {
              tokens: richTokens,
              rules: longRule,
              components: longComponentsDoc,
              skeleton: '<div class="cds-shell-preview">CDS Shell</div>',
            },
          }),
        })
      ).status,
    ).toBe(201);
    expect((await postCommand('framework.adopt', { frameworkId: 'FW-CDS-UI', version: 1 })).status).toBe(201);
    expect((await publishFramework('FW-MAP-ADMIN', 0, 'MAP 产品平台')).status).toBe(201);
    expect((await publishFramework('FW-LLMGW', 0, 'LLMGW 模型网关')).status).toBe(201);

    const ws = await getWorkspace();
    const cdsFw = ws.frameworks.find(f => f.id === 'FW-CDS-UI')!;
    const resolved = resolveFrameworkProfile(cdsFw, cdsFw.versions[0]);

    // 1. Semantic color bucketing extracts real CSS variable names (zero --token-color-*) and keeps --primary-foreground out of primaryColors & stage muted text
    expect(resolved.primaryColors.map(c => c.cssVar)).toEqual(['--primary']);
    expect(resolved.neutralColors.map(c => c.cssVar)).toEqual([
      '--surface-base',
      '--surface-raised',
      '--surface-sunken',
      '--hairline',
      '--foreground',
      '--muted-foreground',
      '--primary-foreground',
    ]);
    expect(resolved.semanticColors.map(c => c.cssVar)).toEqual(['--ok']);
    expect(resolved.specialColors.map(c => c.cssVar)).toEqual(['--series-1']);

    // 2. Detail header moves framework switcher inline left (.fw2-title-switcher), renders compact right constraint trigger,
    // and keeps 展开全文 even for short multi-sentence notes (<83 chars)
    const fwShortMultiNote: DesignWorkspace['frameworks'][number] = {
      ...cdsFw,
      versions: [
        ...cdsFw.versions,
        {
          ...cdsFw.versions[0],
          version: 2,
          note: '首项变更。另一个必须保留的变更说明',
        },
      ],
    };
    const historyHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-CDS-UI&tab=history`] },
        createElement(DesignFrameworkView, { framework: fwShortMultiNote, tab: 'history', onTab: () => {}, workspace: ws }),
      ),
    );
    expect(historyHtml).toContain('fw2-title-switcher');
    expect(historyHtml).toContain('约束 · 宽松');
    expect(historyHtml).toContain('data-testid="empty-proposal-inline-bar"');
    expect(historyHtml).toContain('data-testid="framework-version-timeline"');
    expect([...historyHtml.matchAll(/展开全文/g)]).toHaveLength(2);

    // 3. 01 principles protects attention with 1-sentence human lead + keyword pills + expand toggle on verbose rules
    const principlesHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-CDS-UI&tab=principles`] },
        createElement(DesignFrameworkView, { framework: cdsFw, tab: 'principles', onTab: () => {}, workspace: ws }),
      ),
    );
    expect(principlesHtml).toContain('fw2-rule-lead');
    expect(principlesHtml).toContain('fw2-rule-pills');
    expect(principlesHtml).toContain('data-testid="toggle-all-rule-details"');
    expect(principlesHtml).toContain('复用实际系统的壳体。');

    // 4. 02 tokens displays semantic swatch groups + font/radius/skeleton visual cards and folds raw JSON by default
    const tokensHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-CDS-UI&tab=tokens`] },
        createElement(DesignFrameworkView, { framework: cdsFw, tab: 'tokens', onTab: () => {}, workspace: ws }),
      ),
    );
    expect(tokensHtml).toContain('表面与中性色');
    expect(tokensHtml).toContain('数据图表与专用色');
    expect(tokensHtml).toContain('--surface-base');
    expect(tokensHtml).not.toContain('--token-color-1');
    expect(tokensHtml).toContain('data-testid="toggle-raw-tokens-json"');
    // Plan A compact two-track tab bar + eyebrow02 fix
    const navMatch = tokensHtml.match(/<nav\b[^>]*aria-label="框架标签"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? '';
    expect(navMatch).toContain('class="fw2-tab-track"');
    expect(navMatch).toContain('aria-label="规范视图"');
    expect(navMatch).toContain('aria-label="治理与版本"');
    expect(navMatch.replace(/<[^>]+>/g, '').trim()).toMatch(/^初衷与范围/);
    expect(navMatch).not.toContain('00');
    expect(navMatch).not.toContain('01 交互原则');
    expect(navMatch).not.toContain('(6)');
    expect(navMatch).not.toContain('(4)');
    expect(navMatch).toContain('class="fw2-tab-count">6</span>');
    expect(navMatch).toContain('class="fw2-tab-count">4</span>');
    expect(tokensHtml).toContain('令牌与视觉规范');
    expect(tokensHtml).not.toContain('class="fw2-eyebrow-pill">CDS 公共界面框架 · 交互原则与模块架构');
    expect(tokensHtml).not.toContain('class="fw2-eyebrow-pill">CDS 公共界面框架 · 标准组件标本');

    // 5. 03 components renders live interactive seed specimens and folds long raw components markdown
    const componentsHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-CDS-UI&tab=components`] },
        createElement(DesignFrameworkView, { framework: cdsFw, tab: 'components', onTab: () => {}, workspace: ws }),
      ),
    );
    expect(componentsHtml).toContain('fw2-comp-grid');
    expect(componentsHtml).toContain('data-testid="toggle-raw-components-doc"');
    expect(componentsHtml).toContain('--fw-stage-muted:hsl(24 10% 40%)');
    expect(componentsHtml).not.toContain('--fw-stage-muted:hsl(0 0% 100%)');

    // 6. 04 states renders live core feedback state specimens even for raw-material frameworks and drops broken 01 tab label
    const statesHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&framework=FW-CDS-UI&tab=states`] },
        createElement(DesignFrameworkView, { framework: cdsFw, tab: 'states', onTab: () => {}, workspace: ws }),
      ),
    );
    expect(statesHtml).toContain('fw2-states-grid');
    expect(statesHtml).not.toContain('01 原则与规则');

    // 7. Hub renders 3-col System Identity Trio (collapsing 9-dim matrix) and collapses 0-override binding table into 1 bar
    const wsWithModules: DesignWorkspace = {
      ...ws,
      systems: [
        {
          id: 'cds',
          name: 'CDS',
          framework: 'FW-CDS-UI',
          modules: [
            { id: 'shell', name: '公共壳' },
            { id: 'design', name: '设计' },
          ],
        },
      ],
    };
    const trioHubHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [`/design?project=${projectId}&view=frameworks`] },
        createElement(DesignFrameworkHub, {
          workspace: wsWithModules,
          frameworks: wsWithModules.frameworks,
          designs: [],
          onSelectFramework: () => {},
        }),
      ),
    );
    expect(trioHubHtml).toContain('data-testid="hub-system-identity-trio"');
    expect(trioHubHtml).toContain('data-testid="hub-toggle-synergy-matrix"');
    expect(trioHubHtml).not.toContain('09 给智能体的硬契约');
    expect(trioHubHtml).toContain('data-testid="hub-bindings-collapsed-bar"');
    expect(trioHubHtml).toContain('0 项特殊覆写');
  });
});
